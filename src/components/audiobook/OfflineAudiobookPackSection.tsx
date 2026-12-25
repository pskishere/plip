import { useCallback, useEffect, useMemo, useState } from 'react';
import { translate } from '../../lib/i18n';
import type { BookMeta, TtsSettings } from '../../types/book';
import type { TranslationLanguage } from '../../lib/ai/bookTranslation';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import {
  buildAudiobookPackId,
  cancelDesktopComputeJob,
  canRunDesktopComputeJobs,
  DESKTOP_JOBS_CHANGED_EVENT,
  enqueueDesktopAudiobookPackJob,
  getDesktopComputeJobsForBook,
  useCloudDriveConnected,
  type DesktopComputeJob,
} from '../../lib/media/desktopComputeJobs';
import { useHasOnlineDesktop, useLiveJobProgress } from '../../lib/media/deviceEventBus';
import {
  cancelOfflineAudiobookBuild,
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
import { resolveLocalPlaybackVoice } from '../../lib/audio/localVoices';
import { narrationVoice, supportsLocalZipVoice } from '../../lib/audio/edgeVoices';

interface OfflineAudiobookPackSectionProps {
  book: BookMeta;
  ttsSettings: TtsSettings;
  narrationLanguage: TranslationLanguage | null;
  activeLanguage?: string | null;
  voiceLabel: string;
}

export function OfflineAudiobookPackSection({
  book,
  ttsSettings,
  narrationLanguage,
  activeLanguage,
  voiceLabel,
}: OfflineAudiobookPackSectionProps) {
  const isDesktop = canRunDesktopComputeJobs();
  const isNative = isTauriApp();
  const cloudConnected = useCloudDriveConnected();
  const hasOnlineDesktop = useHasOnlineDesktop();
  const [jobs, setJobs] = useState<DesktopComputeJob[]>([]);
  const [localPacks, setLocalPacks] = useState<LocalAudiobookPackSummary[]>([]);
  const [cloudPacks, setCloudPacks] = useState<CloudAudiobookPackSummary[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [downloadingPackId, setDownloadingPackId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<OfflineAudiobookDownloadProgress | null>(null);
  const [actionError, setActionError] = useState('');

  const effectiveLang = narrationLanguage ?? activeLanguage ?? null;
  const targetEngine: 'local_zipvoice' | 'edge' =
    ttsSettings.engine === 'local_zipvoice' && supportsLocalZipVoice(effectiveLang)
      ? 'local_zipvoice'
      : 'edge';
  const targetVoice =
    targetEngine === 'local_zipvoice'
      ? resolveLocalPlaybackVoice(ttsSettings, effectiveLang)
      : narrationVoice(ttsSettings.edgeVoice, effectiveLang);
  const currentPackId = useMemo(
    () =>
      buildAudiobookPackId({
        bookId: book.id,
        engine: targetEngine,
        voice: targetVoice,
        language: narrationLanguage,
      }),
    [book.id, targetEngine, targetVoice, narrationLanguage],
  );

  useEffect(() => {
    if (!cloudConnected) {
      setJobs([]);
      setLocalPacks([]);
      return;
    }
    let active = true;
    const refresh = () => {
      void Promise.all([
        getDesktopComputeJobsForBook(book.id, 'book_audiobook').catch(() => [] as DesktopComputeJob[]),
        listLocalOfflineAudiobookPacks(book.id).catch(() => [] as LocalAudiobookPackSummary[]),
      ]).then(([nextJobs, nextPacks]) => {
        if (!active) return;
        setJobs(nextJobs);
        setLocalPacks(nextPacks);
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
  }, [book.id, cloudConnected]);

  // Phones only: once per book, quietly check whether the desktop already
  // prepared an audiobook pack in the cloud even when the live device bus or
  // the sync loop has not delivered it yet. The manual "检查云端" button
  // re-runs the same lookup through `checkCloud`.
  const [checkingCloud, setCheckingCloud] = useState(false);
  const checkCloud = useCallback(() => {
    if (!cloudConnected || isDesktop || !isNative) return;
    setCheckingCloud(true);
    void listCloudOfflineAudiobookPacks(book.id)
      .then((nextCloudPacks) => {
        setCloudPacks(nextCloudPacks);
      })
      .finally(() => {
        setCheckingCloud(false);
      });
  }, [book.id, cloudConnected, isDesktop, isNative]);

  useEffect(() => {
    if (!cloudConnected || isDesktop || !isNative) {
      setCloudPacks([]);
      return;
    }
    let active = true;
    const initialCheck = window.setTimeout(() => {
      if (!active) return;
      setCheckingCloud(true);
      void listCloudOfflineAudiobookPacks(book.id)
        .then((nextCloudPacks) => {
          if (active) setCloudPacks(nextCloudPacks);
        })
        .finally(() => {
          if (active) setCheckingCloud(false);
        });
    }, 1500);
    const onChanged = () => {
      if (!active) return;
      void listCloudOfflineAudiobookPacks(book.id)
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
  }, [book.id, cloudConnected, isDesktop, isNative]);

  useEffect(() => {
    if (!cloudConnected || !isNative) return;
    let dispose: (() => void) | undefined;
    let active = true;
    void listenOfflineAudiobookDownloadProgress((progress) => {
      if (!active || progress.bookId !== book.id) return;
      setDownloadProgress(progress);
    }).then((unlisten) => {
      if (active) dispose = unlisten;
      else unlisten();
    });
    return () => {
      active = false;
      dispose?.();
    };
  }, [book.id, cloudConnected, isNative]);

  // Match exact pack first, or any pack for this book & language (so phone can
  // immediately download/play a pack generated with desktop's preferred voice).
  const matchingLocalPack =
    localPacks.find((p) => p.packId === currentPackId) ??
    localPacks.find((p) => (p.language ?? null) === (narrationLanguage ?? null)) ??
    null;

  const matchingJob =
    jobs.find((j) => j.audiobookPackId === currentPackId) ??
    jobs.find((j) => (j.audiobookLanguage ?? null) === (narrationLanguage ?? null)) ??
    null;

  // Desktop may have finished a pack while the phone was away: it lives in the
  // cloud drive as independent named assets, not necessarily in the job list
  // the phone synced. Prefer the exact pack, then any pack for this language.
  const matchingCloudPack =
    !isDesktop && !matchingLocalPack && !matchingJob
      ? cloudPacks.find((p) => p.packId === currentPackId) ??
        cloudPacks.find((p) => (p.language ?? null) === (narrationLanguage ?? null)) ??
        null
      : null;

  const liveProgress = useLiveJobProgress(matchingJob?.id);
  const isGenerating =
    Boolean(liveProgress) || matchingJob?.status === 'pending' || matchingJob?.status === 'running';
  const downloadablePackId =
    !isGenerating && matchingJob?.status === 'done' && matchingJob.audiobookPackId
      ? matchingJob.audiobookPackId
      : !isGenerating && !isDesktop && matchingCloudPack && !matchingCloudPack.complete
        ? matchingCloudPack.packId
        : !isGenerating && !isDesktop && matchingLocalPack && !matchingLocalPack.complete
          ? matchingLocalPack.packId
          : null;
  const isDownloading = downloadingPackId != null;

  const handleGenerate = async () => {
    if (!cloudConnected || submitting) return;
    setActionError('');
    setSubmitting(true);
    try {
      await enqueueDesktopAudiobookPackJob({
        bookId: book.id,
        bookTitle: book.title,
        engine: targetEngine,
        voice: targetVoice,
        voiceLabel: voiceLabel || targetVoice,
        language: narrationLanguage,
        totalChapters: book.totalChapters,
      });
    } catch (err) {
      setActionError(localizeNativeError(err) || translate('提交任务失败'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDownload = async (packId: string) => {
    if (isDownloading) return;
    setActionError('');
    setDownloadingPackId(packId);
    setDownloadProgress(null);
    try {
      await downloadOfflineAudiobookPack(packId);
    } catch (err) {
      setActionError(localizeNativeError(err) || translate('下载语音失败'));
    } finally {
      setDownloadingPackId(null);
      setDownloadProgress(null);
    }
  };

  const handleDeleteLocal = async (packId: string) => {
    setActionError('');
    try {
      await deleteOfflineAudiobookPack(packId, false);
    } catch (err) {
      setActionError(localizeNativeError(err) || translate('清理语音失败'));
    }
  };

  const handleClearGenerated = async (packId: string) => {
    setActionError('');
    try {
      await deleteOfflineAudiobookPack(packId, true);
    } catch (err) {
      setActionError(localizeNativeError(err) || translate('清理语音失败'));
    }
  };

  if (!cloudConnected) return null;

  return (
    <div className="space-y-2 border-t border-[var(--plip-border)]/70 pt-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-[var(--plip-ink)]">{translate('离线语音')}</span>
        {!isDesktop && (
          <span className="inline-flex items-center gap-1 rounded-full bg-[var(--plip-surface-muted)] px-1.5 py-0.5 text-[10px] text-[var(--plip-ink-soft)]">
            <span
              className={`size-1.5 rounded-full ${hasOnlineDesktop ? 'bg-emerald-500' : 'bg-[var(--plip-ink-muted)]/50'}`}
              aria-hidden="true"
            />
            {hasOnlineDesktop ? translate('桌面端在线') : translate('桌面端离线')}
          </span>
        )}
      </div>

      {isGenerating ? (
        <div className="space-y-2 rounded-xl bg-[var(--plip-surface-muted)]/70 px-2.5 py-2.5 text-[11px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0 flex-1 basis-40 text-[var(--plip-accent)]">
              {liveProgress?.message ||
                (matchingJob?.status === 'pending'
                  ? hasOnlineDesktop || isDesktop
                    ? translate('已交给桌面端，等待开始制作…')
                    : translate('已交给桌面端，上线后会自动制作语音…')
                  : translate('正在制作语音…'))}
            </span>
            <div className="flex shrink-0 items-center gap-1.5">
              {matchingJob && (
                <button
                  type="button"
                  onClick={() => {
                    if (isDesktop && matchingJob.audiobookPackId) {
                      void cancelOfflineAudiobookBuild(matchingJob.audiobookPackId);
                    }
                    void cancelDesktopComputeJob(matchingJob.id);
                  }}
                  className="inline-flex min-h-7 cursor-pointer items-center rounded-lg bg-[var(--plip-surface)] px-2.5 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
                >
                  {translate('取消')}
                </button>
              )}
              {!isDesktop && (
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new Event('plip:request-cloud-sync'))}
                  className="inline-flex min-h-7 shrink-0 cursor-pointer items-center rounded-lg bg-[var(--plip-surface)] px-2.5 text-[11px] font-medium text-[var(--plip-accent)]"
                >
                  {translate('刷新')}
                </button>
              )}
            </div>
          </div>
          <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
            <div
              className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
              style={{
                width: `${Math.max(
                  6,
                  Math.round(
                    (liveProgress
                      ? liveProgress.progress
                      : matchingJob?.totalChapters
                        ? (matchingJob.completedChapters ?? 0) / matchingJob.totalChapters
                        : 0.08) * 100,
                  ),
                )}%`,
              }}
            />
          </div>
          {matchingLocalPack && matchingLocalPack.downloadedChapters.length > 0 && (
            <p className="truncate text-[10.5px] text-[var(--plip-ink-soft)]">
              {translate('已完成 {done}/{total} 章 · {size}（已完成章节已可离线听）', {
                done: matchingLocalPack.downloadedChapters.length,
                total: Math.max(matchingLocalPack.totalChapters, matchingLocalPack.downloadedChapters.length),
                size: formatPackBytes(matchingLocalPack.localBytes),
              })}
            </p>
          )}
        </div>
      ) : isDownloading ? (
        <div className="space-y-1.5 rounded-xl bg-[var(--plip-surface-muted)]/70 px-2.5 py-2 text-[11px]">
          <p className="text-[var(--plip-accent)]">
            {downloadProgress && downloadProgress.total > 0
              ? translate('正在下载离线语音（{completed}/{total} 章）…', {
                  completed: downloadProgress.completed,
                  total: downloadProgress.total,
                })
              : translate('正在从云盘下载语音…')}
          </p>
          <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
            <div
              className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
              style={{
                width: `${Math.max(
                  8,
                  downloadProgress && downloadProgress.total > 0
                    ? Math.round((downloadProgress.completed / downloadProgress.total) * 100)
                    : 12,
                )}%`,
              }}
            />
          </div>
        </div>
      ) : matchingLocalPack?.complete ? (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-emerald-500/10 px-2.5 py-2 text-[11px]">
          <div className="min-w-0">
            <p className="truncate font-medium text-emerald-700 dark:text-emerald-400">
              {translate('已离线下载 · {size}', { size: formatPackBytes(matchingLocalPack.localBytes) })}
            </p>
            <p className="truncate text-[10.5px] text-[var(--plip-ink-soft)]">
              {matchingLocalPack.voiceLabel} · {translate('{count} 章 · 断网可听', { count: matchingLocalPack.downloadedChapters.length })}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleDeleteLocal(matchingLocalPack.packId)}
            className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-md bg-[var(--plip-surface)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
          >
            {translate('清理')}
          </button>
        </div>
      ) : downloadablePackId && isNative ? (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--plip-surface-muted)]/70 px-2.5 py-2 text-[11px]">
          <div className="min-w-0">
            <p className="truncate font-medium text-[var(--plip-ink)]">
              {translate('桌面端已生成的语音')}
            </p>
            <p className="truncate text-[10.5px] text-[var(--plip-ink-soft)]">
              {matchingCloudPack
                ? translate('{count} 章 · {size} · 无需桌面端在线', {
                    count: matchingCloudPack.totalChapters,
                    size: formatPackBytes(matchingCloudPack.totalBytes),
                  })
                : `${(matchingJob?.audiobookVoiceLabel || matchingLocalPack?.voiceLabel || voiceLabel)} · ${formatPackBytes(matchingJob?.totalBytes ?? matchingLocalPack?.totalBytes)}`}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleClearGenerated(downloadablePackId)}
              className="inline-flex min-h-6 cursor-pointer items-center rounded-md bg-[var(--plip-surface)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
            >
              {translate('清理')}
            </button>
            <button
              type="button"
              onClick={() => void handleDownload(downloadablePackId)}
              className="inline-flex min-h-8 cursor-pointer items-center rounded-lg bg-[var(--plip-accent)] px-3 text-[11px] font-medium text-white hover:opacity-90"
            >
              {translate('离线下载')}
            </button>
          </div>
        </div>
      ) : matchingLocalPack && matchingLocalPack.downloadedChapters.length > 0 && isDesktop ? (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--plip-surface-muted)]/70 px-2.5 py-2 text-[11px]">
          <div className="min-w-0">
            <p className="truncate font-medium text-[var(--plip-ink)]">
              {translate('已生成 {done}/{total} 章 · {size}', {
                done: matchingLocalPack.downloadedChapters.length,
                total: Math.max(matchingLocalPack.totalChapters, matchingLocalPack.downloadedChapters.length),
                size: formatPackBytes(matchingLocalPack.localBytes),
              })}
            </p>
            <p className="truncate text-[10.5px] text-[var(--plip-ink-soft)]">
              {matchingLocalPack.voiceLabel} · {translate('剩余章节尚未生成')}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleGenerate()}
              className="h-7 shrink-0 cursor-pointer rounded-lg bg-[var(--plip-accent)] px-2.5 text-[11px] font-medium text-white hover:opacity-90 disabled:opacity-50"
            >
              {translate('继续生成')}
            </button>
            <button
              type="button"
              onClick={() => void handleDeleteLocal(matchingLocalPack.packId)}
              className="inline-flex min-h-6 shrink-0 cursor-pointer items-center rounded-md bg-[var(--plip-surface)] px-2 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
            >
              {translate('清理')}
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-1.5">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleGenerate()}
            className="flex h-9 w-full cursor-pointer items-center justify-center rounded-xl bg-[var(--plip-accent-soft)] px-3 text-xs font-medium text-[var(--plip-accent)] hover:opacity-90 disabled:opacity-50"
          >
            {submitting
              ? translate('正在提交…')
              : isDesktop
                ? translate('制作语音并保存到云盘')
                : translate('交给桌面端制作语音')}
          </button>
          <p className="text-[10.5px] leading-relaxed text-[var(--plip-ink-muted)]">
            {matchingJob?.status === 'failed' && matchingJob.error
              ? matchingJob.error
              : isDesktop
                ? translate('在这台设备上制作整本书的语音并保存到云盘，手机下载后离线也能听。')
                : translate('由桌面端制作整本书的语音并保存到云盘，下载后离线也能听。')}
          </p>
          {!isDesktop && isNative && (
            <button
              type="button"
              disabled={checkingCloud}
              onClick={() => checkCloud()}
              className="flex w-full cursor-pointer items-center justify-center gap-1.5 rounded-lg px-2 py-1 text-[10.5px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] disabled:opacity-50"
            >
              <span
                className={`size-1.5 shrink-0 rounded-full ${
                  checkingCloud
                    ? 'animate-pulse bg-[var(--plip-accent)]'
                    : cloudPacks.length > 0
                      ? 'bg-emerald-500'
                      : 'bg-[var(--plip-ink-muted)]/50'
                }`}
                aria-hidden="true"
              />
              {checkingCloud
                ? translate('正在检查云盘…')
                : cloudPacks.length > 0
                  ? translate('桌面端已生成的语音（{count} 个）', { count: cloudPacks.length })
                  : translate('检查云盘')}
            </button>
          )}
        </div>
      )}

      {actionError && (
        <p role="alert" className="text-[11px] text-[var(--plip-danger)]">
          {actionError}
        </p>
      )}
    </div>
  );
}
