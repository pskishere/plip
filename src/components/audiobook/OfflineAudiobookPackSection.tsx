import { translate } from "../../lib/i18n";
import type { LocalTtsModelVariant, TtsSettings } from "../../types/book";
import type { TranslationLanguage } from "../../lib/ai/translationTypes";
import { cancelDesktopComputeJob } from "../../lib/media/desktopComputeJobs";
import {
  cancelOfflineAudiobookBuild,
  formatPackBytes,
} from "../../lib/audio/offlineAudiobook";
import { isCustomLocalVoice, LOCAL_EN_VOICES } from "../../lib/audio/localVoices";
import {
  formatAudiobookEngine,
  formatAudiobookQuality,
  formatAudiobookVoiceLabel,
  formatResourceBytes,
  formatResourceLanguage,
} from "../../lib/media/resourceMeta";
import { Check, RefreshCw } from "../icons/IconfontIcons";
import { triggerHaptic } from "../../lib/native/haptics";
import {
  formatPackStatusLabel,
  formatVoicePackBadge,
  isQwen3Pack,
  packStatusDotClass,
  TTS_CONTROL_GRID_CLASS,
  TTS_CONTROL_LABEL_CLASS,
  TTS_SEGMENTED_BUTTON_ACTIVE_CLASS,
  TTS_SEGMENTED_BUTTON_BASE_CLASS,
  TTS_SEGMENTED_BUTTON_DISABLED_CLASS,
  TTS_SEGMENTED_BUTTON_INACTIVE_CLASS,
  TTS_SEGMENTED_TRACK_CLASS,
  TTS_VOICE_BADGE_BASE_CLASS,
  voicePackBadgeClass,
  type AudiobookPackBadgeStatus,
  type BookAudiobookPackEntry,
  type OfflineAudiobookPackParams,
  type OfflineAudiobookPackSectionProps,
  type UseOfflineAudiobookStateOptions,
  type VoicePackBadgeInfo,
} from "./offlineAudiobookHelpers";
import {
  useOfflineAudiobookState,
  type OfflineAudiobookState,
} from "./useOfflineAudiobookState";

export {
  formatPackStatusLabel,
  formatVoicePackBadge,
  packStatusDotClass,
  TTS_CONTROL_GRID_CLASS,
  TTS_CONTROL_LABEL_CLASS,
  TTS_SEGMENTED_BUTTON_ACTIVE_CLASS,
  TTS_SEGMENTED_BUTTON_BASE_CLASS,
  TTS_SEGMENTED_BUTTON_DISABLED_CLASS,
  TTS_SEGMENTED_BUTTON_INACTIVE_CLASS,
  TTS_SEGMENTED_TRACK_CLASS,
  TTS_VOICE_BADGE_BASE_CLASS,
  useOfflineAudiobookState,
  voicePackBadgeClass,
  type AudiobookPackBadgeStatus,
  type BookAudiobookPackEntry,
  type OfflineAudiobookPackParams,
  type OfflineAudiobookState,
  type UseOfflineAudiobookStateOptions,
  type VoicePackBadgeInfo,
};

interface OfflineExistingPacksListProps {
  state: OfflineAudiobookState;
  canApplyPack?: boolean;
  showCloudRefresh?: boolean;
}

export function OfflineExistingPacksList({
  state,
  canApplyPack = true,
  showCloudRefresh = false,
}: OfflineExistingPacksListProps) {
  const {
    bookPacks,
    isPackLiveActive,
    isDesktop,
    isNative,
    checkingCloud,
    checkCloud,
    downloadingPackId,
    downloadProgress,
    isDownloadingAny,
    handleApplyPack,
    handleDownload,
    handleDeleteLocal,
    handleClearGenerated,
  } = state;

  if (bookPacks.length === 0) return null;

  return (
    <div className="mb-3 space-y-1.5 px-1">
      <div className="flex items-center justify-between gap-2 px-1 py-0.5">
        <span className="text-[11px] font-medium text-[var(--plip-ink-muted)]">
          {translate('本书已有语音包（{count}）', { count: bookPacks.length })}
        </span>
        {showCloudRefresh && !isDesktop && isNative && (
          <button
            type="button"
            disabled={checkingCloud}
            onClick={() => checkCloud()}
            data-variant="ghost"
            data-size="xs"
            className="plip-btn plip-press-control"
          >
            <RefreshCw
              className={`size-2.5 shrink-0 ${checkingCloud ? 'motion-safe:animate-spin text-[var(--plip-accent)]' : ''}`}
              aria-hidden="true"
            />
            <span>{checkingCloud ? translate('正在检查云盘…') : translate('检查云盘')}</span>
          </button>
        )}
      </div>
      {bookPacks.map((pack) => {
        const voiceTitle = formatAudiobookVoiceLabel(pack.voiceLabel, pack.voice);
        const languageLabel = formatResourceLanguage(pack.language);
        const rawBytes = pack.localBytes > 0 ? pack.localBytes : pack.totalBytes;
        const size = formatResourceBytes(rawBytes);
        const isPackGenerating = pack.jobStatus === 'pending' || pack.jobStatus === 'running';
        const isDownloadingThis = downloadingPackId === pack.packId;
        const qualityOrEngine = pack.engine === 'local_zipvoice'
          ? (formatAudiobookQuality(pack.quality) || formatAudiobookEngine(pack.engine))
          : formatAudiobookEngine(pack.engine);
        const statusSummary = isPackGenerating
          ? translate('正在制作语音…')
          : pack.status === 'offline'
            ? translate('已离线')
            : pack.status === 'cloud'
              ? translate('云端')
              : '';
        const metaLine = [
          qualityOrEngine,
          translate('{done}/{total} 章', { done: pack.downloaded, total: pack.total }),
          size,
          statusSummary,
        ]
          .filter(Boolean)
          .join(' · ');
        const canApply = Boolean(
          canApplyPack
            && (pack.engine === 'local_zipvoice' || pack.engine === 'edge')
            && pack.voice,
        );
        const isActiveForPack = pack.isCurrent && (!canApply || isPackLiveActive(pack));
        const canDownloadThis = Boolean(
          !isDesktop && isNative && !pack.complete && !isPackGenerating && (pack.hasCloud || pack.isLocal),
        );
        return (
          <div
            key={pack.packId}
            className={`space-y-1.5 rounded-xl px-2.5 py-2 text-[11px] transition-colors ${
              isActiveForPack
                ? 'bg-[var(--plip-accent-soft-solid)]'
                : 'bg-[var(--plip-surface-muted)]'
            }`}
          >
            <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
              <div className="min-w-0 flex-1 basis-[9.5rem] space-y-0.5">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span
                    className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(pack.status)}`}
                    aria-hidden="true"
                  />
                  <span className="break-words text-[12px] font-semibold text-[var(--plip-ink)]">{voiceTitle}</span>
                  <span className="shrink-0 rounded-full bg-[var(--plip-surface)] px-2 py-[3px] text-[11px] font-medium leading-tight text-[var(--plip-ink-soft)] shadow-[var(--plip-elev-ctrl)]">
                    {languageLabel}
                  </span>
                </div>
                <p className="break-words text-[11px] leading-snug tabular-nums text-[var(--plip-ink-muted)]">
                  {metaLine}
                </p>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {isActiveForPack ? (
                  <span className="inline-flex h-[var(--plip-control-h-xs)] items-center rounded-full bg-[var(--plip-surface)] px-2.5 text-[11px] font-medium text-[var(--plip-accent)] shadow-[var(--plip-elev-ctrl)]">
                    {translate('当前使用')}
                  </span>
                ) : canApply ? (
                  <button
                    type="button"
                    onClick={() => handleApplyPack(pack)}
                    data-variant="soft"
                    data-size="xs"
                    className="plip-btn plip-press-control"
                  >
                    {translate('使用')}
                  </button>
                ) : null}
                {canDownloadThis && (
                  <button
                    type="button"
                    disabled={isDownloadingAny}
                    onClick={() => void handleDownload(pack.packId)}
                    data-variant="primary"
                    data-size="xs"
                    className="plip-btn plip-press-control"
                  >
                    {translate('离线下载')}
                  </button>
                )}
                {isPackGenerating && pack.jobId ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (isDesktop) {
                        void cancelOfflineAudiobookBuild(pack.packId);
                      }
                      void cancelDesktopComputeJob(pack.jobId!);
                    }}
                    data-variant="secondary"
                    data-size="xs"
                    className="plip-btn plip-press-control"
                  >
                    {translate('取消')}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => void (pack.isLocal ? handleDeleteLocal(pack.packId) : handleClearGenerated(pack.packId))}
                    data-variant="secondary"
                    data-size="xs"
                    className="plip-btn plip-press-control"
                  >
                    {translate('清理')}
                  </button>
                )}
              </div>
            </div>
            {isDownloadingThis && (
              <div className="space-y-1 pt-0.5">
                <p className="text-[11px] text-[var(--plip-accent)]">
                  {downloadProgress && downloadProgress.packId === pack.packId && downloadProgress.total > 0
                    ? translate('正在下载离线语音（{completed}/{total} 章）…', {
                        completed: downloadProgress.completed,
                        total: downloadProgress.total,
                      })
                    : translate('正在从云盘下载语音…')}
                </p>
                <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--plip-set-prog-track)]">
                  <div
                    className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
                    style={{
                      width: `${Math.max(
                        8,
                        downloadProgress && downloadProgress.packId === pack.packId && downloadProgress.total > 0
                          ? Math.round((downloadProgress.completed / downloadProgress.total) * 100)
                          : 12,
                      )}%`,
                    }}
                  />
                </div>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

interface OfflinePackActionFooterProps {
  state: OfflineAudiobookState;
  voiceLabel: string;
  ttsSettings: TtsSettings;
  localTtsSupported?: boolean;
  localTtsModelVariant?: LocalTtsModelVariant;
  narrationLanguage: TranslationLanguage | null;
  canApplyPack?: boolean;
  showMetaBar?: boolean;
  showCloudRefresh?: boolean;
  className?: string;
}

export function OfflinePackActionFooter({
  state,
  voiceLabel,
  ttsSettings,
  localTtsSupported = true,
  narrationLanguage,
  canApplyPack = true,
  showMetaBar = true,
  showCloudRefresh = true,
  className = 'shrink-0 space-y-1.5 px-3 py-2.5',
}: OfflinePackActionFooterProps) {
  const {
    isDesktop,
    isNative,
    hasOnlineDesktop,
    checkingCloud,
    checkCloud,
    activeTotalBytes,
    selectedLanguage,
    selectedEngine,
    otherBookPacks,
    currentPackId,
    matchedPackId,
    matchingLocalPack,
    matchingCloudPack,
    matchingJob,
    liveProgress,
    resolvedVoiceLabel,
    isGenerating,
    activeGeneratingPackId,
    readyChaptersCount,
    totalExpectedChapters,
    canDownloadPartialWhileGenerating,
    downloadablePackId,
    isDownloadingAny,
    isDownloadingCurrent,
    downloadProgress,
    submitting,
    actionError,
    handleGenerate,
    handleDownload,
    handleDeleteLocal,
    handleClearGenerated,
    handleApplyPack,
  } = state;

  const canShowFooterMeta = showMetaBar && !isDesktop;

  const fullGeneratingMessage =
    liveProgress?.message
    || (matchingJob?.status === 'pending'
      ? hasOnlineDesktop || isDesktop
        ? translate('已交给桌面端，等待开始制作…')
        : translate('已交给桌面端，上线后会自动制作语音…')
      : translate('正在制作语音…'));

  const compactGeneratingLabel = (() => {
    if (matchingJob?.status === 'pending' && !liveProgress) {
      return fullGeneratingMessage;
    }
    const base =
      totalExpectedChapters > 0
        ? translate('制作中 {done}/{total}', {
            done: readyChaptersCount,
            total: totalExpectedChapters,
          })
        : translate('正在制作语音…');
    const sizeText = activeTotalBytes > 0 ? formatResourceBytes(activeTotalBytes) : '';
    return sizeText ? `${base} · ${sizeText}` : base;
  })();

  const generatingPercent = Math.max(
    6,
    Math.round(
      (liveProgress
        ? liveProgress.progress
        : matchingJob?.totalChapters
          ? (matchingJob.completedChapters ?? 0) / matchingJob.totalChapters
          : 0.08) * 100,
    ),
  );

  // On mobile (!localTtsSupported), expose a quick "使用" action when the
  // downloaded pack differs from the currently active TTS configuration.
  const canApplyMatchingLocal = Boolean(
    canApplyPack
    && !localTtsSupported
    && matchingLocalPack?.complete
    && selectedEngine === 'local_zipvoice'
    && (
      ttsSettings.engine !== 'local_zipvoice'
      || (narrationLanguage ?? null) !== (selectedLanguage ?? null)
      || (isQwen3Pack(matchingLocalPack)
        ? (ttsSettings.localModelVariant ?? 'fp32') !== 'qwen3'
          || (ttsSettings.localQwenVoice ?? 'serena') !== matchingLocalPack.voice
        : (ttsSettings.localModelVariant ?? 'fp32') === 'qwen3'
          || (LOCAL_EN_VOICES.some((v) => v.id === matchingLocalPack.voice)
            ? isCustomLocalVoice(ttsSettings.localVoice) || (ttsSettings.localEnglishVoice ?? 'british-male') !== matchingLocalPack.voice
            : ttsSettings.localVoice !== matchingLocalPack.voice))
    ),
  );

  return (
    <div className={className}>
      {canShowFooterMeta && (
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded-full bg-[var(--plip-surface-muted)] px-2 py-0.5 text-[11px] font-medium text-[var(--plip-ink-soft)]">
              <span
                className={`size-1.5 rounded-full ${hasOnlineDesktop ? 'bg-[var(--plip-success)]' : 'bg-[var(--plip-ink-muted)]/50'}`}
                aria-hidden="true"
              />
              {hasOnlineDesktop ? translate('桌面端在线') : translate('桌面端离线')}
            </span>
          </div>
          {showCloudRefresh && isNative && (
            <button
              type="button"
              disabled={checkingCloud}
              onClick={() => checkCloud()}
              data-variant="ghost"
              data-size="xs"
              className="plip-btn plip-press-control"
            >
              <RefreshCw
                className={`size-3 shrink-0 ${checkingCloud ? 'motion-safe:animate-spin text-[var(--plip-accent)]' : ''}`}
                aria-hidden="true"
              />
              <span>{checkingCloud ? translate('正在检查云盘…') : translate('检查云盘')}</span>
            </button>
          )}
        </div>
      )}

      {isGenerating ? (
        <div className="space-y-1.5 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-[11px]">
          <div className="flex items-center justify-between gap-2">
            <span
              title={fullGeneratingMessage}
              className="min-w-0 flex-1 break-words text-[11px] font-medium leading-4 tabular-nums text-[var(--plip-accent)]"
            >
              {compactGeneratingLabel}
            </span>
            <div className="flex shrink-0 items-center gap-1">
              {canDownloadPartialWhileGenerating && !isDownloadingAny && activeGeneratingPackId && (
                <button
                  type="button"
                  onClick={() => void handleDownload(activeGeneratingPackId)}
                  data-variant="primary"
                  data-size="xs"
                  className="plip-btn plip-press-control"
                >
                  {translate('下载已生成（{ready}/{total}）', {
                    ready: readyChaptersCount,
                    total: totalExpectedChapters,
                  })}
                </button>
              )}
              {!isDesktop && (
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new Event('plip:request-cloud-sync'))}
                  data-variant="secondary"
                  data-size="xs"
                  className="plip-btn plip-press-control text-[var(--plip-accent)]"
                >
                  {translate('刷新')}
                </button>
              )}
              {matchingJob && (
                <button
                  type="button"
                  onClick={() => {
                    if (isDesktop && matchingJob.audiobookPackId) {
                      void cancelOfflineAudiobookBuild(matchingJob.audiobookPackId);
                    }
                    void cancelDesktopComputeJob(matchingJob.id);
                  }}
                  data-variant="secondary"
                  data-size="xs"
                  className="plip-btn plip-press-control"
                >
                  {translate('取消')}
                </button>
              )}
            </div>
          </div>
          <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--plip-set-prog-track)]">
            <div
              className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
              style={{ width: `${generatingPercent}%` }}
            />
          </div>
          {!isDesktop && isNative && isDownloadingCurrent && (
            <div className="space-y-1 pt-0.5">
              <p className="break-words text-[11px] leading-4 text-[var(--plip-accent)]">
                {downloadProgress
                && (downloadProgress.packId === currentPackId || downloadProgress.packId === matchedPackId)
                && downloadProgress.total > 0
                  ? translate('正在下载已生成语音（{completed}/{total} 章）…', {
                      completed: downloadProgress.completed,
                      total: downloadProgress.total,
                    })
                  : translate('正在从云盘下载语音…')}
              </p>
              <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--plip-set-prog-track)]">
                <div
                  className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
                  style={{
                    width: `${Math.max(
                      8,
                      downloadProgress
                        && (downloadProgress.packId === currentPackId || downloadProgress.packId === matchedPackId)
                        && downloadProgress.total > 0
                        ? Math.round((downloadProgress.completed / downloadProgress.total) * 100)
                        : 12,
                    )}%`,
                  }}
                />
              </div>
            </div>
          )}
        </div>
      ) : isDownloadingCurrent ? (
        <div className="space-y-1.5 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-[11px]">
          <p className="break-words text-[11px] leading-4 text-[var(--plip-accent)]">
            {downloadProgress
            && (downloadProgress.packId === currentPackId || downloadProgress.packId === matchedPackId)
            && downloadProgress.total > 0
              ? translate('正在下载离线语音（{completed}/{total} 章）…', {
                  completed: downloadProgress.completed,
                  total: downloadProgress.total,
                })
              : translate('正在从云盘下载语音…')}
          </p>
          <div className="h-1 w-full overflow-hidden rounded-full bg-[var(--plip-set-prog-track)]">
            <div
              className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
              style={{
                width: `${Math.max(
                  8,
                  downloadProgress
                    && (downloadProgress.packId === currentPackId || downloadProgress.packId === matchedPackId)
                    && downloadProgress.total > 0
                    ? Math.round((downloadProgress.completed / downloadProgress.total) * 100)
                    : 12,
                )}%`,
              }}
            />
          </div>
        </div>
      ) : matchingLocalPack?.complete ? (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--plip-success-soft)] px-2.5 py-1.5 text-[11px]">
          <div className="min-w-0">
            <p className="break-words font-medium leading-4 text-[var(--plip-success-ink)]">
              {translate('已离线下载 · {size}', { size: formatPackBytes(matchingLocalPack.localBytes) })}
            </p>
            <p className="break-words text-[11px] leading-4 text-[var(--plip-ink-soft)]">
              {formatAudiobookVoiceLabel(matchingLocalPack.voiceLabel, matchingLocalPack.voice)} · {translate('{count} 章 · 断网可听', { count: matchingLocalPack.downloadedChapters.length })}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {canApplyMatchingLocal && (
              <button
                type="button"
                onClick={() => handleApplyPack(matchingLocalPack)}
                data-variant="soft"
                data-size="xs"
                className="plip-btn plip-press-control"
              >
                {translate('使用')}
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleDeleteLocal(matchingLocalPack.packId)}
              data-variant="secondary"
              data-size="xs"
              className="plip-btn plip-press-control"
            >
              {translate('清理')}
            </button>
          </div>
        </div>
      ) : downloadablePackId && isNative ? (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-[11px]">
          <div className="min-w-0">
            <p className="break-words font-medium leading-4 text-[var(--plip-ink)]">
              {matchingLocalPack && matchingLocalPack.downloadedChapters.length > 0
                ? translate('本机已缓存 {done}/{total} 章 · {size}', {
                    done: matchingLocalPack.downloadedChapters.length,
                    total: totalExpectedChapters,
                    size: formatPackBytes(matchingLocalPack.localBytes),
                  })
                : translate('桌面端已生成的语音')}
            </p>
            <p className="break-words text-[11px] leading-4 text-[var(--plip-ink-soft)]">
              {matchingLocalPack && matchingLocalPack.downloadedChapters.length > 0
                ? translate('云端已有 {ready} 章，可继续下载剩余章节', {
                    ready: Math.max(readyChaptersCount, matchingLocalPack.downloadedChapters.length),
                  })
                : matchingCloudPack
                  ? translate('{count} 章 · {size} · 无需桌面端在线', {
                      count: matchingCloudPack.totalChapters,
                      size: formatPackBytes(matchingCloudPack.totalBytes),
                    })
                  : `${formatAudiobookVoiceLabel(matchingJob?.audiobookVoiceLabel || matchingLocalPack?.voiceLabel || resolvedVoiceLabel || voiceLabel)} · ${formatPackBytes(matchingJob?.totalBytes ?? matchingLocalPack?.totalBytes)}`}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void handleClearGenerated(downloadablePackId)}
              data-variant="secondary"
              data-size="sm"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              {translate('清理')}
            </button>
            <button
              type="button"
              disabled={isDownloadingAny}
              onClick={() => void handleDownload(downloadablePackId)}
              data-variant="primary"
              data-size="sm"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              {matchingLocalPack && matchingLocalPack.downloadedChapters.length > 0
                ? translate('下载剩余章节')
                : translate('离线下载')}
            </button>
          </div>
        </div>
      ) : matchingLocalPack && matchingLocalPack.downloadedChapters.length > 0 && isDesktop ? (
        <div className="flex items-center justify-between gap-2 rounded-xl bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-[11px]">
          <div className="min-w-0">
            <p className="break-words font-medium leading-4 text-[var(--plip-ink)]">
              {translate('已生成 {done}/{total} 章 · {size}', {
                done: matchingLocalPack.downloadedChapters.length,
                total: Math.max(matchingLocalPack.totalChapters, matchingLocalPack.downloadedChapters.length),
                size: formatPackBytes(matchingLocalPack.localBytes),
              })}
            </p>
            <p className="break-words text-[11px] leading-4 text-[var(--plip-ink-soft)]">
              {formatAudiobookVoiceLabel(matchingLocalPack.voiceLabel, matchingLocalPack.voice)} · {translate('剩余章节尚未生成')}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void handleGenerate()}
              data-variant="primary"
              data-size="xs"
              className="plip-btn plip-press-control"
            >
              {translate('继续生成')}
            </button>
            <button
              type="button"
              onClick={() => void handleDeleteLocal(matchingLocalPack.packId)}
              data-variant="secondary"
              data-size="xs"
              className="plip-btn plip-press-control"
            >
              {translate('清理')}
            </button>
          </div>
        </div>
      ) : (
        <div className="space-y-1">
          <button
            type="button"
            disabled={submitting}
            onClick={() => void handleGenerate()}
            data-variant="soft"
            data-size="sm"
            className="plip-btn plip-press-control plip-nav-hit relative w-full"
          >
            {submitting
              ? translate('正在提交…')
              : matchingJob?.status === 'paused'
                ? translate('继续生成')
                : otherBookPacks.length > 0
                ? isDesktop
                  ? translate('制作此参数语音并保存到云盘')
                  : translate('交给桌面端按此参数制作语音')
                : isDesktop
                  ? translate('制作语音并保存到云盘')
                  : translate('交给桌面端制作语音')}
          </button>
          <p
            className="text-center text-[11px] leading-[1.45] text-[var(--plip-ink-muted)]"
          >
            {matchingJob?.status === 'failed' && matchingJob.error
              ? matchingJob.error
              : isDesktop
                ? translate('在这台设备上制作整本书的语音并保存到云盘，手机下载后离线也能听。')
                : translate('由桌面端制作整本书的语音并保存到云盘，下载后离线也能听。')}
          </p>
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

export function OfflineAudiobookPackSection({
  embeddedInTab = false,
  book,
  ttsSettings,
  localTtsSupported = true,
  localTtsModelVariant = 'compact',
  localTtsQwen3Supported = false,
  narrationLanguage,
  activeLanguage,
  voiceLabel,
  onApplyPackParams,
}: OfflineAudiobookPackSectionProps) {
  const state = useOfflineAudiobookState({
    book,
    ttsSettings,
    localTtsSupported,
    localTtsModelVariant,
    narrationLanguage,
    activeLanguage,
    voiceLabel,
    onApplyPackParams,
  });

  if (!state.activeCloud) return null;

  const {
    languageChoices,
    selectedLanguage,
    handleSelectLanguage,
    selectedEngine,
    selectedLocalVariant,
    zipVoiceAllowed,
    qwen3Allowed,
    localZipVoiceAllowed,
    handleSelectEngine,
    selectedVoice,
    setSelectedVoice,
    voiceSelectOptions,
    selectedQuality,
    setSelectedQuality,
    bookPacks,
    getLanguagePackStatus,
    getEnginePackStatus,
    getQualityPackStatus,
    getVoicePackInfo,
  } = state;

  const showLanguageRow = languageChoices.length > 1;
  const showQwen3Engine =
    localTtsQwen3Supported
    || !localTtsSupported
    || localTtsModelVariant === 'qwen3'
    || bookPacks.some((pack) => pack.engine === 'local_zipvoice' && isQwen3Pack(pack));
  const showQualityRow = selectedEngine === 'local_zipvoice' && selectedLocalVariant !== 'qwen3';
  const localEngineLabel = selectedLocalVariant === 'qwen3' ? translate('本地 Qwen3') : translate('本地 ZipVoice');
  const localEngineStatus = getEnginePackStatus('local_zipvoice');
  const zipVoiceEngineStatus = getEnginePackStatus('local_zipvoice', 'fp32');
  const qwen3EngineStatus = getEnginePackStatus('local_zipvoice', 'qwen3');
  const edgeEngineStatus = getEnginePackStatus('edge');

  return (
    <div
      className={
        embeddedInTab
          ? 'flex min-h-0 flex-1 flex-col'
          : 'space-y-2.5 pt-3'
      }
    >
      <div
        className={
          embeddedInTab
            ? 'shrink-0 px-4 pb-2.5 pt-1 sm:px-5'
            : 'space-y-2'
        }
      >
        {!embeddedInTab && (
          <div className="text-xs font-medium text-[var(--plip-ink)]">{translate('离线语音')}</div>
        )}

        <div className={TTS_CONTROL_GRID_CLASS}>
          {showLanguageRow && (
            <>
              <span className={TTS_CONTROL_LABEL_CLASS}>
                {translate('语音语种')}
              </span>
              <div
                role="group"
                aria-label={translate('语音语种')}
                className={
                  languageChoices.length <= 3
                    ? `${TTS_SEGMENTED_TRACK_CLASS} ${languageChoices.length === 2 ? 'grid-cols-2' : 'grid-cols-3'}`
                    : `${TTS_SEGMENTED_TRACK_CLASS} !flex overflow-x-auto plip-no-scrollbar`
                }
              >
                {languageChoices.map((lang) => {
                  const active = (selectedLanguage ?? null) === (lang ?? null);
                  const langStatus = getLanguagePackStatus(lang);
                  const langTitle = langStatus
                    ? `${formatResourceLanguage(lang)} · ${formatPackStatusLabel(langStatus)}`
                    : formatResourceLanguage(lang);
                  return (
                    <button
                      key={lang ?? 'source'}
                      type="button"
                      aria-pressed={active}
                      title={langTitle}
                      onClick={() => handleSelectLanguage(lang)}
                      className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} ${
                        languageChoices.length > 3 ? 'shrink-0 px-2.5' : ''
                      } ${
                        active
                          ? TTS_SEGMENTED_BUTTON_ACTIVE_CLASS
                          : TTS_SEGMENTED_BUTTON_INACTIVE_CLASS
                      }`}
                    >
                      {langStatus && (
                        <span
                          className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(langStatus)}`}
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate">{formatResourceLanguage(lang)}</span>
                    </button>
                  );
                })}
              </div>
            </>
          )}

          <span className={TTS_CONTROL_LABEL_CLASS}>
            {translate('语音引擎')}
          </span>
          {showQwen3Engine ? (
            <div
              role="group"
              aria-label={translate('语音引擎')}
              className={`${TTS_SEGMENTED_TRACK_CLASS} grid-cols-3`}
            >
              <button
                type="button"
                aria-pressed={selectedEngine === 'edge'}
                title={
                  edgeEngineStatus
                    ? `${translate('微软 Edge')} · ${formatPackStatusLabel(edgeEngineStatus)}`
                    : translate('微软 Edge')
                }
                onClick={() => handleSelectEngine('edge')}
                className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} px-1.5 ${
                  selectedEngine === 'edge'
                    ? TTS_SEGMENTED_BUTTON_ACTIVE_CLASS
                    : TTS_SEGMENTED_BUTTON_INACTIVE_CLASS
                }`}
              >
                {edgeEngineStatus && (
                  <span
                    className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(edgeEngineStatus)}`}
                    aria-hidden="true"
                  />
                )}
                <span className="truncate">Edge</span>
              </button>
              <button
                type="button"
                disabled={!zipVoiceAllowed}
                aria-pressed={selectedEngine === 'local_zipvoice' && selectedLocalVariant !== 'qwen3'}
                title={
                  zipVoiceEngineStatus
                    ? `${translate('本地 ZipVoice')} · ${formatPackStatusLabel(zipVoiceEngineStatus)}`
                    : translate('本地 ZipVoice')
                }
                onClick={() => handleSelectEngine('local_zipvoice', 'fp32')}
                className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} px-1.5 ${
                  !zipVoiceAllowed
                    ? TTS_SEGMENTED_BUTTON_DISABLED_CLASS
                    : selectedEngine === 'local_zipvoice' && selectedLocalVariant !== 'qwen3'
                      ? TTS_SEGMENTED_BUTTON_ACTIVE_CLASS
                      : TTS_SEGMENTED_BUTTON_INACTIVE_CLASS
                }`}
              >
                {zipVoiceEngineStatus && (
                  <span
                    className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(zipVoiceEngineStatus)}`}
                    aria-hidden="true"
                  />
                )}
                <span className="truncate">ZipVoice</span>
              </button>
              <button
                type="button"
                disabled={!qwen3Allowed}
                aria-pressed={selectedEngine === 'local_zipvoice' && selectedLocalVariant === 'qwen3'}
                title={
                  qwen3EngineStatus
                    ? `${translate('本地 Qwen3')} · ${formatPackStatusLabel(qwen3EngineStatus)}`
                    : translate('本地 Qwen3')
                }
                onClick={() => handleSelectEngine('local_zipvoice', 'qwen3')}
                className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} px-1.5 ${
                  !qwen3Allowed
                    ? TTS_SEGMENTED_BUTTON_DISABLED_CLASS
                    : selectedEngine === 'local_zipvoice' && selectedLocalVariant === 'qwen3'
                      ? TTS_SEGMENTED_BUTTON_ACTIVE_CLASS
                      : TTS_SEGMENTED_BUTTON_INACTIVE_CLASS
                }`}
              >
                {qwen3EngineStatus && (
                  <span
                    className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(qwen3EngineStatus)}`}
                    aria-hidden="true"
                  />
                )}
                <span className="truncate">Qwen3</span>
              </button>
            </div>
          ) : (
            <div
              role="group"
              aria-label={translate('语音引擎')}
              className={`${TTS_SEGMENTED_TRACK_CLASS} grid-cols-2`}
            >
              <button
                type="button"
                disabled={!localZipVoiceAllowed}
                aria-pressed={selectedEngine === 'local_zipvoice'}
                title={
                  localEngineStatus
                    ? `${localEngineLabel} · ${formatPackStatusLabel(localEngineStatus)}`
                    : localEngineLabel
                }
                onClick={() => handleSelectEngine('local_zipvoice')}
                className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} ${
                  !localZipVoiceAllowed
                    ? TTS_SEGMENTED_BUTTON_DISABLED_CLASS
                    : selectedEngine === 'local_zipvoice'
                      ? TTS_SEGMENTED_BUTTON_ACTIVE_CLASS
                      : TTS_SEGMENTED_BUTTON_INACTIVE_CLASS
                }`}
              >
                {localEngineStatus && (
                  <span
                    className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(localEngineStatus)}`}
                    aria-hidden="true"
                  />
                )}
                <span className="truncate">{localEngineLabel}</span>
              </button>
              <button
                type="button"
                aria-pressed={selectedEngine === 'edge'}
                title={
                  edgeEngineStatus
                    ? `${translate('微软 Edge')} · ${formatPackStatusLabel(edgeEngineStatus)}`
                    : translate('微软 Edge')
                }
                onClick={() => handleSelectEngine('edge')}
                className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} ${
                  selectedEngine === 'edge'
                    ? TTS_SEGMENTED_BUTTON_ACTIVE_CLASS
                    : TTS_SEGMENTED_BUTTON_INACTIVE_CLASS
                }`}
              >
                {edgeEngineStatus && (
                  <span
                    className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(edgeEngineStatus)}`}
                    aria-hidden="true"
                  />
                )}
                <span className="truncate">{translate('微软 Edge')}</span>
              </button>
            </div>
          )}

          {showQualityRow && (
            <>
              <span className={TTS_CONTROL_LABEL_CLASS}>
                {translate('合成音质')}
              </span>
              <div
                role="group"
                aria-label={translate('合成音质')}
                className={`${TTS_SEGMENTED_TRACK_CLASS} grid-cols-3`}
              >
                {(['fast', 'balanced', 'high'] as const).map((quality) => {
                  const active = selectedQuality === quality;
                  const qualityStatus = getQualityPackStatus(quality);
                  const label =
                    quality === 'fast'
                      ? translate('快速')
                      : quality === 'high'
                        ? translate('高清')
                        : translate('均衡');
                  return (
                    <button
                      key={quality}
                      type="button"
                      aria-pressed={active}
                      title={
                        qualityStatus
                          ? `${label} · ${formatPackStatusLabel(qualityStatus)}`
                          : label
                      }
                      onClick={() => {
                        triggerHaptic('selection');
                        setSelectedQuality(quality);
                      }}
                      className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} ${
                        active
                          ? TTS_SEGMENTED_BUTTON_ACTIVE_CLASS
                          : TTS_SEGMENTED_BUTTON_INACTIVE_CLASS
                      }`}
                    >
                      {qualityStatus && (
                        <span
                          className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(qualityStatus)}`}
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate">{label}</span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>

      <div
        className={
          embeddedInTab
            ? 'min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-2.5 sm:px-4'
            : 'space-y-2'
        }
      >
        <OfflineExistingPacksList
          state={state}
          canApplyPack={Boolean(onApplyPackParams)}
          showCloudRefresh
        />

        <div
          role="group"
          aria-label={translate('朗读音色')}
          className="space-y-2"
        >
          {voiceSelectOptions.extra.length > 0 && (
            <div className="space-y-0.5">
              {voiceSelectOptions.extra.map((voice) => {
                const active = voice.id === selectedVoice;
                const packInfo = getVoicePackInfo(voice.id);
                return (
                  <button
                    key={voice.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      triggerHaptic('selection');
                      setSelectedVoice(voice.id);
                    }}
                    className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                      active
                        ? 'bg-[var(--plip-accent-soft-solid)] font-semibold text-[var(--plip-accent)]'
                        : 'text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)]'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      {packInfo && (
                        <span
                          className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(packInfo.status, !packInfo.exactQuality)}`}
                          aria-hidden="true"
                        />
                      )}
                      <span className="break-words leading-snug">{voice.label}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {packInfo && (
                        <span
                          className={`${TTS_VOICE_BADGE_BASE_CLASS} ${voicePackBadgeClass(packInfo, active)}`}
                        >
                          {formatVoicePackBadge(packInfo)}
                        </span>
                      )}
                      {active && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {voiceSelectOptions.groups.map((group) => (
            <div key={group.label} className="space-y-0.5">
              <div className="px-2.5 py-1 text-[11px] font-medium text-[var(--plip-ink-muted)]">
                {group.label}
              </div>
              {group.voices.map((voice) => {
                const active = voice.id === selectedVoice;
                const packInfo = getVoicePackInfo(voice.id);
                return (
                  <button
                    key={voice.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => {
                      triggerHaptic('selection');
                      setSelectedVoice(voice.id);
                    }}
                    className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                      active
                        ? 'bg-[var(--plip-accent-soft-solid)] font-semibold text-[var(--plip-accent)]'
                        : 'text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)]'
                    }`}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      {packInfo && (
                        <span
                          className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(packInfo.status, !packInfo.exactQuality)}`}
                          aria-hidden="true"
                        />
                      )}
                      <span className="break-words leading-snug">{voice.label}</span>
                    </span>
                    <span className="flex shrink-0 items-center gap-1.5">
                      {packInfo && (
                        <span
                          className={`${TTS_VOICE_BADGE_BASE_CLASS} ${voicePackBadgeClass(packInfo, active)}`}
                        >
                          {formatVoicePackBadge(packInfo)}
                        </span>
                      )}
                      {active && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
                    </span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      </div>

      <OfflinePackActionFooter
        state={state}
        voiceLabel={voiceLabel}
        ttsSettings={ttsSettings}
        localTtsSupported={localTtsSupported}
        narrationLanguage={narrationLanguage}
        canApplyPack={Boolean(onApplyPackParams)}
        showCloudRefresh={bookPacks.length === 0}
        className={
          embeddedInTab
            ? 'shrink-0 space-y-1.5 px-4 py-3 sm:px-5'
            : 'space-y-1.5'
        }
      />
    </div>
  );
}

