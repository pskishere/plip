import { memo, useEffect, useState, useSyncExternalStore } from 'react';
import { translate } from '../../lib/i18n';
import { cancelLocalMt, isTauriApp } from '../../lib/native/tauriBridge';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import {
  wholeBookJobKey,
  wholeBookTranslationManager,
  type WholeBookProgress,
} from '../../lib/ai/wholeBookTranslationManager';
import {
  canRunDesktopComputeJobs,
  clearFinishedDesktopComputeJobs,
  DESKTOP_JOBS_CHANGED_EVENT,
  loadDesktopComputeJobs,
  removeDesktopComputeJob,
  type DesktopComputeJob,
} from '../../lib/media/desktopComputeJobs';
import { DesktopJobRow } from './DesktopJobRow';
import {
  acknowledgeDesktopTasksTray,
  DESKTOP_TRAY_VISIBLE_EVENT,
  isDesktopTasksTrayEnabled,
  LocalWholeBookJobRow,
  setDesktopTasksTrayEnabled,
} from './DesktopTasksTray';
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
import { peerPlatformLabel, useDeviceBusState } from '../../lib/media/deviceEventBus';
import {
  describeDesktopComputeStatus,
  rankDesktopPeers,
  setPreferredDesktopDeviceId,
  usePreferredDesktopDeviceId,
} from '../../lib/media/desktopComputeRouting';
import { SegmentedControl } from '../common/SegmentedControl';
import { Switch } from '../common/Switch';
import { ComputerDesktop, DevicePhoneMobile, Globe, Layers, Wifi } from '../icons/IconfontIcons';
import { SettingsModule } from './SettingsModule';
import {
  deleteOfflineAudiobookPack,
  downloadOfflineAudiobookPack,
  listenOfflineAudiobookDownloadProgress,
  listLocalOfflineAudiobookPacks,
  OFFLINE_AUDIOBOOK_CHANGED_EVENT,
  type LocalAudiobookPackSummary,
  type OfflineAudiobookDownloadProgress,
} from '../../lib/audio/offlineAudiobook';

interface DesktopTasksAndOfflineSectionProps {
  cloudConnected: boolean;
  /** Opens the task's book on the page the reader last saved. */
  onOpenBook?: (bookId: string) => void;
}

export const DesktopTasksAndOfflineSection = memo(function DesktopTasksAndOfflineSection({
  cloudConnected,
  onOpenBook,
}: DesktopTasksAndOfflineSectionProps) {
  const isDesktop = canRunDesktopComputeJobs();
  const isNative = isTauriApp();
  const deviceBus = useDeviceBusState();
  const preferredDesktopId = usePreferredDesktopDeviceId();
  const externalPlugins = useInstalledExternalPlugins();
  const installedPluginIds =
    externalPlugins.length > 0
      ? new Set(externalPlugins.map((p) => p.id))
      : getInstalledExternalPluginIdsSync();
  // Online peer devices on the bus: desktop peers ordered by live compute score
  // (preferred / idle / hardware capacity), followed by mobile & web peers.
  const rankedDesktopPeers = rankDesktopPeers(
    deviceBus.peers,
    { kind: 'any' },
    preferredDesktopId,
  ).map((entry) => entry.peer);
  const desktopRankOrder = new Map(rankedDesktopPeers.map((peer, idx) => [peer.device, idx]));
  const onlineDevices = deviceBus.peers.slice().sort((a, b) => {
    const rank = (role: string) => (role === 'desktop' ? 0 : role === 'mobile' ? 1 : 2);
    const diff = rank(a.role) - rank(b.role);
    if (diff !== 0) return diff;
    if (a.role === 'desktop' && b.role === 'desktop') {
      const ra = desktopRankOrder.get(a.device) ?? Number.MAX_SAFE_INTEGER;
      const rb = desktopRankOrder.get(b.device) ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
    }
    return (a.name || a.device).localeCompare(b.name || b.device);
  });
  const onlineDesktopPeers = onlineDevices.filter((peer) => peer.role === 'desktop');
  const preferredDesktopIsOnline = Boolean(
    preferredDesktopId && onlineDesktopPeers.some((peer) => peer.device === preferredDesktopId),
  );
  const showDesktopSelector = !isDesktop && (onlineDesktopPeers.length >= 2 || Boolean(preferredDesktopId));
  const [jobs, setJobs] = useState<DesktopComputeJob[]>([]);
  const [libraryBooks, setLibraryBooks] = useState<QueueBook[] | null>(null);
  const [packs, setPacks] = useState<LocalAudiobookPackSummary[]>([]);
  const [downloadingPackId, setDownloadingPackId] = useState<string | null>(null);
  const [clearingPackId, setClearingPackId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<OfflineAudiobookDownloadProgress | null>(null);
  const [error, setError] = useState('');
  const [jobFilter, setJobFilter] = useState<'all' | 'active' | 'finished'>('all');
  const [trayEnabled, setTrayEnabled] = useState<boolean>(() => isDesktopTasksTrayEnabled());
  const localWholeBookSnapshot = useSyncExternalStore(
    wholeBookTranslationManager.subscribe,
    wholeBookTranslationManager.getSnapshot,
    wholeBookTranslationManager.getSnapshot,
  );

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

  const localPackById = new Map(packs.map((p) => [p.packId, p]));
  const bookTitleById = new Map((libraryBooks ?? []).map((b) => [b.id, b.title]));
  const shelf = isDesktop ? libraryBooks : null;
  const taskJobs = jobs.filter((job) => isListedDesktopTask(job));
  const localWholeBookJobs = Array.from(localWholeBookSnapshot.values()).sort((a, b) => {
    const rank = (phase: WholeBookProgress['phase']) => (phase === 'running' ? 0 : phase === 'paused' ? 1 : 2);
    return rank(a.phase) - rank(b.phase);
  });
  const visibleLocalWholeBookJobs = jobFilter === 'active'
    ? localWholeBookJobs.filter((job) => job.phase === 'running')
    : jobFilter === 'finished'
      ? localWholeBookJobs.filter((job) => job.phase !== 'running')
      : localWholeBookJobs;
  const visibleJobs = (jobFilter === 'active'
    ? taskJobs.filter((job) => jobCountsAsInProgress(job, shelf, installedPluginIds))
    : jobFilter === 'finished'
      ? taskJobs.filter((job) => job.status !== 'pending' && job.status !== 'running')
      : taskJobs
  ).slice().sort(compareDesktopTaskOrder);
  const finishedJobs = taskJobs.filter((job) => job.status !== 'pending' && job.status !== 'running');
  const finishedLocalWholeBookJobs = localWholeBookJobs.filter((job) => job.phase !== 'running');
  const hasAnyTasks = taskJobs.length > 0 || localWholeBookJobs.length > 0;
  const hasAnyVisibleTasks = visibleJobs.length > 0 || visibleLocalWholeBookJobs.length > 0;

  const handlePauseLocalWholeBook = (job: WholeBookProgress) => {
    wholeBookTranslationManager.pause(job.bookId, job.engine, job.language, job.packId);
    if (wholeBookTranslationManager.getActiveJobsSnapshot().length === 0) {
      const anyDesktopRunning = jobs.some(
        (item) => item.kind === 'book_translation' && item.status === 'running',
      );
      if (!anyDesktopRunning) void cancelLocalMt({ unload: true });
    }
  };

  const handleCancelLocalWholeBook = (job: WholeBookProgress) => {
    wholeBookTranslationManager.cancel(job.bookId, job.engine, job.language, job.packId);
    if (wholeBookTranslationManager.getActiveJobsSnapshot().length === 0) {
      const anyDesktopRunning = jobs.some(
        (item) => item.kind === 'book_translation' && item.status === 'running',
      );
      if (!anyDesktopRunning) void cancelLocalMt({ unload: true });
    }
  };

  const handleClearLocalWholeBook = (job: WholeBookProgress) => {
    wholeBookTranslationManager.clearJob(job.bookId, job.engine, job.language, job.packId);
  };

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

  const handleRemoveJob = (jobId: string) => {
    setError('');
    void removeDesktopComputeJob(jobId).catch((err) => {
      setError(localizeNativeError(err) || translate('清理语音失败'));
    });
  };

  const handleClearFinishedJobs = () => {
    setError('');
    for (const job of finishedLocalWholeBookJobs) {
      wholeBookTranslationManager.clearJob(job.bookId, job.engine, job.language, job.packId);
    }
    if (finishedJobs.length > 0) {
      void clearFinishedDesktopComputeJobs().catch((err) => {
        setError(localizeNativeError(err) || translate('清理语音失败'));
      });
    }
  };

  return (
    <>
      <SettingsModule
        icon={Wifi}
        label={translate('在线设备')}
        titleId="profile-desktop-devices-title"
        action={
          <span
            className="plip-set-dot"
            data-state={isDesktop || deviceBus.hasOnlineDesktop ? 'ok' : 'idle'}
          >
            {isDesktop
              ? translate('当前设备在线')
              : deviceBus.hasOnlineDesktop
                ? translate('桌面端在线')
                : translate('桌面端离线')}
          </span>
        }
      >
        {(onlineDevices.length > 0 || isDesktop || Boolean(preferredDesktopId)) && (
          <div className={onlineDevices.length > 0 && isDesktop ? 'plip-hairline-list' : ''}>
            {onlineDevices.length > 0 && (
              <ul
                aria-labelledby="profile-desktop-devices-title"
                className={`plip-set-list ${isDesktop ? 'pb-3' : ''}`}
                data-dividers="true"
                data-inset="icon"
              >
                {onlineDevices.map((peer) => {
                  const platform = peerPlatformLabel(peer);
                  const title = peer.name || platform;
                  const showPlatform = Boolean(peer.name && peer.name !== platform);
                  const isDesktopPeer =
                    peer.role === 'desktop'
                    || peer.platform === 'macos'
                    || peer.platform === 'windows'
                    || peer.platform === 'desktop';
                  const isMobilePeer = peer.role === 'mobile' || peer.platform === 'ios' || peer.platform === 'android';
                  const DeviceIcon = isMobilePeer
                    ? DevicePhoneMobile
                    : isDesktopPeer
                      ? ComputerDesktop
                      : Globe;
                  const iconTone = isDesktopPeer ? 'blue' : isMobilePeer ? 'emerald' : 'violet';
                  const loadSummary = isDesktopPeer ? describeDesktopComputeStatus(peer.compute) : null;
                  const showActionButton = isDesktopPeer && showDesktopSelector;
                  const statusParts: string[] = [];
                  if (showPlatform && (loadSummary || showActionButton)) {
                    statusParts.push(platform);
                  }
                  if (loadSummary) {
                    const loadLabel =
                      loadSummary.tone === 'busy'
                        ? translate('运行中')
                        : loadSummary.tone === 'high_load'
                          ? translate('高负载')
                          : loadSummary.tone === 'low_mem'
                            ? translate('内存紧张')
                            : translate('空闲');
                    statusParts.push(loadLabel);
                    if (typeof loadSummary.availRamGb === 'number') {
                      statusParts.push(translate('{gb} GB 可用', { gb: loadSummary.availRamGb.toFixed(1) }));
                    }
                  }
                  const isPinnedPreferred = preferredDesktopId === peer.device;
                  return (
                    <li key={peer.device} className="flex min-w-0 items-center gap-3">
                      <span
                        aria-hidden="true"
                        className="plip-set-app-ico"
                        data-tone={iconTone}
                      >
                        <DeviceIcon className="size-full" />
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium text-[var(--plip-ink)]">
                          {title}
                        </div>
                        {statusParts.length > 0 && (
                          <div className="truncate text-[11px] text-[var(--plip-ink-muted)]">
                            {statusParts.join(' · ')}
                          </div>
                        )}
                      </div>
                      {showActionButton ? (
                        <button
                          type="button"
                          onClick={() =>
                            setPreferredDesktopDeviceId(isPinnedPreferred ? null : peer.device)
                          }
                          className={`plip-inline-act plip-nav-hit relative shrink-0 text-[12px] ${
                            isPinnedPreferred ? 'font-medium text-[var(--plip-accent)]' : ''
                          }`}
                          data-tone={isPinnedPreferred ? undefined : 'muted'}
                        >
                          {isPinnedPreferred ? translate('首选算力') : translate('设为首选')}
                        </button>
                      ) : !loadSummary && showPlatform ? (
                        <span className="shrink-0 text-[12px] text-[var(--plip-ink-muted)]">
                          {platform}
                        </span>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            )}

            {!isDesktop && (onlineDesktopPeers.length >= 2 || (Boolean(preferredDesktopId) && !preferredDesktopIsOnline)) && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-2.5 text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
                <span>
                  {preferredDesktopIsOnline
                    ? translate('优先使用已选电脑的算力，离线或未安装模型时自动切换。')
                    : translate('已自动按硬件算力与当前闲置情况分配任务。')}
                </span>
                {preferredDesktopId && (
                  <button
                    type="button"
                    onClick={() => setPreferredDesktopDeviceId(null)}
                    className="plip-inline-act plip-nav-hit relative shrink-0 text-[11.5px]"
                    data-tone="muted"
                  >
                    {translate('恢复自动分配')}
                  </button>
                )}
              </div>
            )}

            {isDesktop && (
              <label
                className={`plip-set-row cursor-pointer select-none ${
                  onlineDevices.length > 0 ? 'pt-3' : ''
                }`}
                data-nowrap="true"
              >
                <span className="min-w-0 flex-1 text-[13px] font-medium text-[var(--plip-ink)]">
                  {translate('桌面悬浮任务栏')}
                </span>
                <Switch
                  checked={trayEnabled}
                  onCheckedChange={(next) => {
                    setTrayEnabled(next);
                    setDesktopTasksTrayEnabled(next);
                  }}
                />
              </label>
            )}
          </div>
        )}
      </SettingsModule>

      <SettingsModule
        icon={Layers}
        label={translate('桌面任务')}
        titleId="profile-desktop-tasks-title"
        className="gap-4"
        action={
          hasAnyTasks ? (
            <div className="flex flex-wrap items-center gap-4">
              <SegmentedControl<'all' | 'active' | 'finished'>
                ariaLabel={translate('桌面任务')}
                value={jobFilter}
                onChange={setJobFilter}
                options={[
                  { value: 'all', label: translate('全部') },
                  { value: 'active', label: translate('进行中') },
                  { value: 'finished', label: translate('已完成') },
                ]}
              />
              {(finishedJobs.length > 0 || finishedLocalWholeBookJobs.length > 0) && (
                <button
                  type="button"
                  onClick={handleClearFinishedJobs}
                  className="plip-inline-act plip-nav-hit relative text-[12px]"
                  data-tone="muted"
                >
                  {translate('清除已完成')}
                </button>
              )}
            </div>
          ) : undefined
        }
      >
        {!hasAnyTasks ? (
          <p className="text-xs leading-relaxed text-[var(--plip-ink-muted)]">
            {isDesktop
              ? translate('桌面端在线时会自动处理手机发来的翻译、字幕与语音任务。')
              : translate('翻译、字幕与离线语音可交给在线桌面端处理。')}
          </p>
        ) : !hasAnyVisibleTasks ? (
          <p className="text-xs text-[var(--plip-ink-muted)]">
            {jobFilter === 'active'
              ? translate('没有进行中的任务')
              : jobFilter === 'finished'
                ? translate('没有已完成的任务')
                : translate('暂无任务')}
          </p>
        ) : (
          <div className="plip-set-list pt-1" data-dividers="true" data-inset="icon">
            {visibleLocalWholeBookJobs.map((job) => (
              <LocalWholeBookJobRow
                key={wholeBookJobKey(job.bookId, job.engine, job.language, job.packId)}
                job={job}
                title={job.bookTitle || bookTitleById.get(job.bookId) || job.bookId}
                onOpenBook={
                  onOpenBook && (!libraryBooks || libraryBooks.some((book) => book.id === job.bookId))
                    ? onOpenBook
                    : undefined
                }
                onPause={handlePauseLocalWholeBook}
                onCancel={handleCancelLocalWholeBook}
                onClear={handleClearLocalWholeBook}
              />
            ))}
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

        {error && (
          <p role="alert" className="text-xs text-[var(--plip-danger)]">
            {error}
          </p>
        )}
      </SettingsModule>
    </>
  );
});
