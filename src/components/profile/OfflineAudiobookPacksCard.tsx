import { useCallback, useEffect, useState } from 'react';
import { translate } from '../../lib/i18n';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import {
  canRunDesktopComputeJobs,
  DESKTOP_JOBS_CHANGED_EVENT,
  loadDesktopComputeJobs,
  removeDesktopComputeJob,
} from '../../lib/media/desktopComputeJobs';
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
import { describeAudiobookParams, formatResourceBytes } from '../../lib/media/resourceMeta';
import { Download } from '../icons/IconfontIcons';
import { SettingsModule } from './SettingsModule';

interface OfflineAudiobookPacksCardProps {
  cloudConnected: boolean;
}

export function OfflineAudiobookPacksCard({ cloudConnected }: OfflineAudiobookPacksCardProps) {
  const isDesktop = canRunDesktopComputeJobs();
  const isNative = isTauriApp();
  const [packs, setPacks] = useState<LocalAudiobookPackSummary[]>([]);
  const [cloudPacks, setCloudPacks] = useState<CloudAudiobookPackSummary[]>([]);
  const [checkingCloud, setCheckingCloud] = useState(false);
  const [downloadingPackId, setDownloadingPackId] = useState<string | null>(null);
  const [clearingPackId, setClearingPackId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<OfflineAudiobookDownloadProgress | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void listLocalOfflineAudiobookPacks()
        .then((nextPacks) => {
          if (active) setPacks(nextPacks);
        })
        .catch(() => {});
    };
    refresh();
    window.addEventListener(OFFLINE_AUDIOBOOK_CHANGED_EVENT, refresh);
    window.addEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
    window.addEventListener('plip:library-synced', refresh);
    return () => {
      active = false;
      window.removeEventListener(OFFLINE_AUDIOBOOK_CHANGED_EVENT, refresh);
      window.removeEventListener(DESKTOP_JOBS_CHANGED_EVENT, refresh);
      window.removeEventListener('plip:library-synced', refresh);
    };
  }, []);

  const refreshCloudPacks = useCallback(() => {
    if (isDesktop || !isNative || !cloudConnected) return;
    setCheckingCloud(true);
    void listCloudOfflineAudiobookPacks()
      .then((nextCloudPacks) => setCloudPacks(nextCloudPacks))
      .finally(() => setCheckingCloud(false));
  }, [isDesktop, isNative, cloudConnected]);

  useEffect(() => {
    if (isDesktop || !isNative || !cloudConnected) {
      setCloudPacks([]);
      return;
    }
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
    }, 800);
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

  const localPackById = new Map(packs.map((pack) => [pack.packId, pack]));
  const totalLocalBytes = packs.reduce((sum, pack) => sum + pack.localBytes, 0);
  const pendingCloudPacks = cloudPacks.filter(
    (pack) => !localPackById.has(pack.packId) || !pack.complete,
  );

  if (packs.length === 0 && pendingCloudPacks.length === 0 && !error) {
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

  const handleClearCloudPack = async (packId: string) => {
    if (clearingPackId) return;
    setError('');
    setClearingPackId(packId);
    try {
      await deleteOfflineAudiobookPack(packId, true);
      const store = await loadDesktopComputeJobs().catch(() => ({ jobs: [] }));
      const job = store.jobs.find((item) => item.audiobookPackId === packId);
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

  return (
    <SettingsModule
      icon={Download}
      label={translate('离线语音包')}
      titleId="profile-offline-audiobooks-title"
      action={
        packs.length > 0 ? (
          <div className="flex flex-wrap items-center justify-end gap-2.5 text-[11.5px] text-[var(--plip-ink-muted)]">
            <span className="whitespace-nowrap tabular-nums">{formatPackBytes(totalLocalBytes)}</span>
            <span className="plip-slash" aria-hidden="true">/</span>
            <button
              type="button"
              onClick={() => void handleClearAllPacks()}
              className="plip-inline-act plip-nav-hit relative text-[12px]"
              data-tone="danger"
            >
              {translate('全部清理')}
            </button>
          </div>
        ) : undefined
      }
    >
      <div className="space-y-4">
        {packs.length > 0 && (
          <div className="plip-set-list">
            {packs.map((pack) => {
              const paramSummary = describeAudiobookParams({
                language: pack.language,
                engine: pack.engine,
                voiceLabel: pack.voiceLabel,
                voice: pack.voice,
                quality: pack.quality,
              }).join(' · ');
              return (
              <div
                key={pack.packId}
                className="plip-set-row text-xs"
                data-nowrap="true"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex min-w-0 items-baseline gap-x-2">
                    <p title={pack.bookTitle || pack.bookId} className="min-w-0 truncate text-[12.5px] font-medium text-[var(--plip-ink)]">{pack.bookTitle || pack.bookId}</p>
                    <span className="shrink-0 text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                      {formatResourceBytes(pack.localBytes) || formatPackBytes(pack.localBytes)}
                    </span>
                  </div>
                  <p className="text-[11.5px] leading-[1.45] tabular-nums text-[var(--plip-ink-muted)] [overflow-wrap:anywhere]">
                    {paramSummary} ·{' '}
                    {pack.complete
                      ? translate('{count} 章 · 断网可听', { count: pack.downloadedChapters.length })
                      : translate('已生成 {done}/{total} 章（未完成）', {
                          done: pack.downloadedChapters.length,
                          total: Math.max(pack.totalChapters, pack.downloadedChapters.length),
                        })}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void handleDeletePack(pack.packId)}
                  className="plip-inline-act plip-nav-hit relative shrink-0 text-[12px]"
                  data-tone="danger"
                >
                  {translate('清理')}
                </button>
              </div>
              );
            })}
          </div>
        )}

        {pendingCloudPacks.length > 0 && (
          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="plip-set-subhead min-w-0">
                {translate('云端待下载')}
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <button
                  type="button"
                  disabled={checkingCloud || clearingPackId !== null}
                  onClick={() => void handleClearAllCloudPacks()}
                  className="plip-inline-act plip-nav-hit relative text-[12px] disabled:opacity-50"
                  data-tone="danger"
                >
                  {translate('全部清理')}
                </button>
                <span className="plip-slash" aria-hidden="true">/</span>
                <button
                  type="button"
                  disabled={checkingCloud}
                  onClick={() => refreshCloudPacks()}
                  className="plip-inline-act plip-nav-hit relative text-[12px] disabled:opacity-50"
                  data-tone="muted"
                >
                  {checkingCloud ? translate('正在检查云盘…') : translate('刷新')}
                </button>
              </div>
            </div>
            <div className="plip-set-list">
            {pendingCloudPacks.map((pack) => {
              const isThisDownloading = downloadingPackId === pack.packId;
              const paramSummary = describeAudiobookParams({
                language: pack.language,
                engine: pack.engine,
                voiceLabel: pack.voiceLabel,
                voice: pack.voice,
                quality: pack.quality,
              }).join(' · ');
              return (
                <div
                  key={pack.packId}
                  className="plip-set-row text-xs"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex min-w-0 items-baseline gap-x-2">
                      <p title={pack.bookTitle || pack.bookId} className="min-w-0 truncate text-[12.5px] font-medium text-[var(--plip-ink)]">{pack.bookTitle || pack.bookId}</p>
                      <span className="shrink-0 text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                        {formatResourceBytes(pack.totalBytes) || formatPackBytes(pack.totalBytes)}
                      </span>
                    </div>
                    <p className="text-[11.5px] leading-[1.45] tabular-nums text-[var(--plip-ink-muted)] [overflow-wrap:anywhere]">
                      {paramSummary} ·{' '}
                      {isThisDownloading && downloadProgress && downloadProgress.packId === pack.packId && downloadProgress.total > 0
                        ? translate('正在下载离线语音（{completed}/{total} 章）…', {
                            completed: downloadProgress.completed,
                            total: downloadProgress.total,
                          })
                        : translate('{count} 章', { count: pack.totalChapters })}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-2.5">
                    <button
                      type="button"
                      disabled={clearingPackId !== null}
                      onClick={() => void handleClearCloudPack(pack.packId)}
                      className="plip-inline-act plip-nav-hit relative text-[12px] disabled:opacity-50"
                      data-tone="muted"
                    >
                      {translate('清理')}
                    </button>
                    <button
                      type="button"
                      disabled={isThisDownloading || clearingPackId !== null}
                      onClick={() => void handleDownload(pack.packId)}
                      className="plip-press-control plip-nav-hit plip-control-xs relative inline-flex cursor-pointer items-center rounded-[var(--plip-control-radius-sm)] bg-[var(--plip-accent-soft-solid)] px-2.5 font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)] disabled:opacity-50"
                    >
                      {isThisDownloading ? translate('下载中…') : translate('下载')}
                    </button>
                  </div>
                </div>
              );
            })}
            </div>
          </div>
        )}

        {error && (
          <p role="alert" className="text-[11px] text-[var(--plip-danger)]">
            {error}
          </p>
        )}
      </div>
    </SettingsModule>
  );
}
