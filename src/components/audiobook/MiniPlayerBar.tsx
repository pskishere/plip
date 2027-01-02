import { memo, useCallback, useEffect, useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import {
  Check,
  ChevronUpDown,
  Clock,
  Forward15,
  Loader2,
  Pause,
  Play,
  Rewind15,
  AudioLines,
  X,
} from '../icons/IconfontIcons';
import type { BookMeta, LocalTtsModelVariant, LocalTtsQuality, TtsEngine, TtsSettings } from '../../types/book';
import { isHandheldDevice } from '../../lib/mobilePerf';
import type { TranslationLanguage } from '../../lib/ai/bookTranslation';
import {
  isCustomLocalVoice,
  isQwen3LocalVoice,
  LOCAL_EN_VOICES,
} from '../../lib/audio/localVoices';
import {
  getBookTranslationPreferences,
  getDefaultTranslationPreferences,
} from '../../lib/storage/db';
import type {
  AudioPlaybackStatus,
  SleepTimerOption,
  SyncedSentence,
} from '../../hooks/useAudiobook';
import { formatAudiobookVoiceLabel, formatResourceLanguage } from '../../lib/media/resourceMeta';
import { BookCover } from '../common/BookCover';
import { PopoverPresence, useMotionClosing } from '../common/MotionPresence';
import { useOutsideDismiss } from '../../hooks/useOutsideDismiss';
import {
  formatPackStatusLabel,
  formatVoicePackBadge,
  OfflinePackActionFooter,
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
  type OfflineAudiobookPackParams,
} from './OfflineAudiobookPackSection';
import { useCloudDriveConnected } from '../../lib/cloudConnectionState';
import { triggerHaptic } from '../../lib/native/haptics';

interface MiniPlayerBarProps {
  book: BookMeta;
  chapterIndex?: number;
  chapterTitle: string;
  currentSentence: SyncedSentence | null;
  sentenceIndex?: number;
  totalSentences?: number;
  voiceName?: string;
  ttsSettings?: TtsSettings;
  localTtsSupported?: boolean;
  localTtsReady?: boolean;
  localTtsModelVariant?: LocalTtsModelVariant;
  localTtsQwen3Supported?: boolean;
  localTtsInstalledVariants?: LocalTtsModelVariant[];
  narrationLanguage?: TranslationLanguage | null;
  activeLanguage?: string | null;
  sleepTimer?: SleepTimerOption;
  sleepRemainingSec?: number;
  status: AudioPlaybackStatus;
  rate: number;
  inReader?: boolean;
  inReaderToolbar?: boolean;
  desktopOnly?: boolean;
  onExpand: () => void;
  onTogglePlay: () => void;
  onSkipSeconds?: (delta: number) => void;
  onCycleRate?: () => void;
  onCycleSleep?: () => void;
  onSelectEngine?: (engine: TtsEngine, variant?: LocalTtsModelVariant) => void;
  onSelectEdgeVoice?: (voiceId: string) => void;
  onSelectLocalVoice?: (voiceId: string) => void;
  onSelectLocalQuality?: (quality: LocalTtsQuality) => void;
  onSwitchNarrationLanguage?: (language: TranslationLanguage | null) => void;
  onStop: () => void;
}

interface MiniPlayerVoicePopoverProps {
  book: BookMeta;
  voiceName?: string;
  ttsSettings: TtsSettings;
  localTtsSupported: boolean;
  localTtsReady: boolean;
  localTtsModelVariant?: LocalTtsModelVariant;
  localTtsQwen3Supported?: boolean;
  localTtsInstalledVariants?: LocalTtsModelVariant[];
  narrationLanguage: TranslationLanguage | null;
  activeLanguage: string | null;
  targetLanguage: TranslationLanguage;
  cloudConnected: boolean;
  onSelectEngine?: (engine: TtsEngine, variant?: LocalTtsModelVariant) => void;
  onSelectEdgeVoice?: (voiceId: string) => void;
  onSelectLocalVoice?: (voiceId: string) => void;
  onSelectLocalQuality?: (quality: LocalTtsQuality) => void;
  onSwitchNarrationLanguage?: (language: TranslationLanguage | null) => void;
  onClose: () => void;
}

const MiniPlayerVoicePopover = memo(function MiniPlayerVoicePopover({
  book,
  voiceName,
  ttsSettings,
  localTtsSupported,
  localTtsReady,
  localTtsModelVariant = 'compact',
  localTtsQwen3Supported = false,
  localTtsInstalledVariants,
  narrationLanguage,
  activeLanguage,
  targetLanguage,
  cloudConnected,
  onSelectEngine,
  onSelectEdgeVoice,
  onSelectLocalVoice,
  onSelectLocalQuality,
  onSwitchNarrationLanguage,
  onClose,
}: MiniPlayerVoicePopoverProps) {
  const handheld = isHandheldDevice();
  const customVoiceActive = isCustomLocalVoice(ttsSettings.localVoice);
  const activeLocalEnVoice = ttsSettings.localEnglishVoice ?? 'british-male';
  const normalizedActiveVariant: 'fp32' | 'qwen3' = localTtsModelVariant === 'qwen3' ? 'qwen3' : 'fp32';

  const canApplyPack = Boolean(
    onSwitchNarrationLanguage || onSelectEngine || onSelectLocalVoice || onSelectEdgeVoice,
  );

  const handleApplyPackParams = useCallback(
    (params: OfflineAudiobookPackParams) => {
      triggerHaptic('selection');
      if (params.engine === 'local_zipvoice') {
        const isQwen = params.modelVariant === 'qwen3' || isQwen3LocalVoice(params.voice);
        const targetVariant: 'fp32' | 'qwen3' = isQwen ? 'qwen3' : 'fp32';
        if (params.voice && onSelectLocalVoice) {
          const isEnLocal = LOCAL_EN_VOICES.some((v) => v.id === params.voice);
          const localVoiceChanged = isQwen
            ? (ttsSettings.localQwenVoice ?? 'serena') !== params.voice
            : isEnLocal
              ? customVoiceActive || activeLocalEnVoice !== params.voice
              : ttsSettings.localVoice !== params.voice;
          if (localVoiceChanged) {
            onSelectLocalVoice(params.voice);
          }
        }
        if (
          onSelectEngine
          && (ttsSettings.engine !== 'local_zipvoice' || normalizedActiveVariant !== targetVariant)
        ) {
          onSelectEngine('local_zipvoice', targetVariant);
        }
        if (params.quality && onSelectLocalQuality && ttsSettings.localQuality !== params.quality) {
          onSelectLocalQuality(params.quality);
        }
      } else {
        if (params.voice && onSelectEdgeVoice && ttsSettings.edgeVoice !== params.voice) {
          onSelectEdgeVoice(params.voice);
        }
        if (onSelectEngine && ttsSettings.engine !== 'edge') {
          onSelectEngine('edge');
        }
      }
      if (
        onSwitchNarrationLanguage
        && (narrationLanguage ?? null) !== (params.language ?? null)
      ) {
        onSwitchNarrationLanguage(params.language);
      }
    },
    [
      activeLocalEnVoice,
      customVoiceActive,
      localTtsSupported,
      narrationLanguage,
      normalizedActiveVariant,
      onSelectEdgeVoice,
      onSelectEngine,
      onSelectLocalQuality,
      onSelectLocalVoice,
      onSwitchNarrationLanguage,
      ttsSettings.edgeVoice,
      ttsSettings.engine,
      ttsSettings.localQuality,
      ttsSettings.localVoice,
      ttsSettings.localQwenVoice,
    ],
  );

  const offline = useOfflineAudiobookState({
    enabled: cloudConnected,
    book,
    ttsSettings,
    localTtsSupported,
    localTtsModelVariant,
    narrationLanguage,
    activeLanguage,
    voiceLabel: voiceName || '',
    onApplyPackParams: canApplyPack ? handleApplyPackParams : undefined,
  });

  const canConfigureLocal = Boolean(localTtsSupported || cloudConnected || handheld);
  const activeEngine = canConfigureLocal ? offline.selectedEngine : 'edge';
  const activeLocalVariant = offline.selectedLocalVariant;
  const showQwen3Engine = Boolean(
    localTtsQwen3Supported
    || (!localTtsSupported && (cloudConnected || handheld))
    || normalizedActiveVariant === 'qwen3'
    || offline.bookPacks.some((pack) => pack.engine === 'local_zipvoice' && isQwen3LocalVoice(pack.voice)),
  );
  const isLocalVariantReady = (variant: 'fp32' | 'qwen3') => {
    if (!localTtsSupported) return true;
    if (localTtsInstalledVariants !== undefined) return localTtsInstalledVariants.includes(variant);
    return variant === normalizedActiveVariant && localTtsReady;
  };
  const zipVoiceReady = isLocalVariantReady('fp32');
  const qwen3Ready = isLocalVariantReady('qwen3');

  const showEngineSwitch = Boolean((localTtsSupported && onSelectEngine) || cloudConnected || (handheld && onSelectEngine));
  const showMultiLangPills = cloudConnected && offline.languageChoices.length > 2;
  const showLanguageRow = Boolean(onSwitchNarrationLanguage || (cloudConnected && offline.languageChoices.length > 1));
  const showQualityRow = (cloudConnected || handheld) && activeEngine === 'local_zipvoice' && activeLocalVariant !== 'qwen3';
  const showTopControls = showLanguageRow || showEngineSwitch || showQualityRow;

  const singleTranslatedChoice =
    offline.languageChoices.find((lang): lang is TranslationLanguage => lang != null) ?? targetLanguage;

  const handleEngineClick = (nextEngine: 'edge' | 'local_zipvoice', nextVariant?: 'fp32' | 'qwen3') => {
    const targetVariant: 'fp32' | 'qwen3' =
      nextEngine === 'local_zipvoice' ? (nextVariant ?? activeLocalVariant) : activeLocalVariant;
    if (nextEngine === 'local_zipvoice') {
      const allowed = targetVariant === 'qwen3' ? offline.qwen3Allowed : offline.zipVoiceAllowed;
      if (!allowed) return;
    }
    if (localTtsSupported) {
      const ready = nextEngine === 'edge' || isLocalVariantReady(targetVariant);
      if (ready || !onSelectEngine) {
        offline.handleSelectEngine(nextEngine, nextEngine === 'local_zipvoice' ? targetVariant : undefined);
      } else {
        triggerHaptic('selection');
      }
      onSelectEngine?.(nextEngine, nextEngine === 'local_zipvoice' ? targetVariant : undefined);
    } else if (cloudConnected || handheld) {
      offline.handleSelectEngine(nextEngine, nextEngine === 'local_zipvoice' ? targetVariant : undefined);
      onSelectEngine?.(nextEngine, nextEngine === 'local_zipvoice' ? targetVariant : undefined);
    }
  };

  const handleVoiceSelect = (voiceId: string) => {
    triggerHaptic('selection');
    if (cloudConnected || handheld) {
      offline.setSelectedVoice(voiceId);
    }
    if (activeEngine === 'edge') {
      if ((localTtsSupported || cloudConnected || handheld) && ttsSettings.engine !== 'edge') {
        onSelectEngine?.('edge');
      }
      onSelectEdgeVoice?.(voiceId);
    } else if (localTtsSupported || cloudConnected || handheld) {
      const targetVariant: 'fp32' | 'qwen3' = isQwen3LocalVoice(voiceId) ? 'qwen3' : 'fp32';
      if (ttsSettings.engine !== 'local_zipvoice' || normalizedActiveVariant !== targetVariant) {
        onSelectEngine?.('local_zipvoice', targetVariant);
      }
      onSelectLocalVoice?.(voiceId);
    }
    if (!cloudConnected && activeEngine === 'edge') {
      onClose();
    }
  };

  const isVoiceActive = (voiceId: string) => {
    if (cloudConnected || handheld) return offline.selectedVoice === voiceId;
    if (activeEngine === 'edge') return ttsSettings.edgeVoice === voiceId;
    if (activeLocalVariant === 'qwen3' || isQwen3LocalVoice(voiceId)) {
      return (ttsSettings.localQwenVoice ?? 'serena') === voiceId;
    }
    if (isCustomLocalVoice(voiceId)) return ttsSettings.localVoice === voiceId;
    if (customVoiceActive) return false;
    const isEn = LOCAL_EN_VOICES.some((v) => v.id === voiceId);
    return isEn ? activeLocalEnVoice === voiceId : ttsSettings.localVoice === voiceId;
  };

  const sourceLangActive = (cloudConnected ? offline.selectedLanguage : narrationLanguage) == null;
  const sourceLangStatus = cloudConnected ? offline.getLanguagePackStatus(null) : null;
  const translatedLangStatus = cloudConnected
    ? offline.getLanguagePackStatus(singleTranslatedChoice)
    : null;
  const edgeEngineLabel = cloudConnected ? translate("微软 Edge") : translate("微软在线语音");
  const localEngineLabel = cloudConnected
    ? (activeLocalVariant === 'qwen3' ? translate("本地 Qwen3") : translate("本地 ZipVoice"))
    : translate("本地离线语音");
  const edgeEngineStatus = cloudConnected ? offline.getEnginePackStatus('edge') : null;
  const localEngineStatus = cloudConnected ? offline.getEnginePackStatus('local_zipvoice') : null;
  const zipVoiceEngineStatus = cloudConnected ? offline.getEnginePackStatus('local_zipvoice', 'fp32') : null;
  const qwen3EngineStatus = cloudConnected ? offline.getEnginePackStatus('local_zipvoice', 'qwen3') : null;

  return (
    <>
      {showTopControls && (
        <div className="shrink-0 px-3 pt-2.5 pb-1.5">
          <div className={TTS_CONTROL_GRID_CLASS}>
            {showLanguageRow && (
              <>
                <span className={TTS_CONTROL_LABEL_CLASS}>{translate("朗读内容")}</span>
                {showMultiLangPills ? (
                  <div
                    role="group"
                    aria-label={translate("朗读内容")}
                    className={
                      offline.languageChoices.length <= 3
                        ? `${TTS_SEGMENTED_TRACK_CLASS} ${offline.languageChoices.length === 2 ? 'grid-cols-2' : 'grid-cols-3'}`
                        : `${TTS_SEGMENTED_TRACK_CLASS} !flex overflow-x-auto plip-no-scrollbar`
                    }
                  >
                    {offline.languageChoices.map((lang) => {
                      const active = (offline.selectedLanguage ?? null) === (lang ?? null);
                      const langStatus = offline.getLanguagePackStatus(lang);
                      const langLabel = formatResourceLanguage(lang);
                      return (
                        <button
                          key={lang ?? 'source'}
                          type="button"
                          aria-pressed={active}
                          title={langStatus ? `${langLabel} · ${formatPackStatusLabel(langStatus)}` : langLabel}
                          onClick={() => {
                            offline.handleSelectLanguage(lang);
                            onSwitchNarrationLanguage?.(lang);
                          }}
                          className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} ${
                            offline.languageChoices.length > 3 ? 'shrink-0 px-2.5' : ''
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
                          <span className="truncate">{langLabel}</span>
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <div
                    role="group"
                    aria-label={translate("朗读内容")}
                    className={`${TTS_SEGMENTED_TRACK_CLASS} grid-cols-2`}
                  >
                    <button
                      type="button"
                      aria-pressed={sourceLangActive}
                      title={
                        sourceLangStatus
                          ? `${translate("听原文")} · ${formatPackStatusLabel(sourceLangStatus)}`
                          : translate("听原文")
                      }
                      onClick={() => {
                        if (cloudConnected) offline.handleSelectLanguage(null);
                        else triggerHaptic('selection');
                        onSwitchNarrationLanguage?.(null);
                      }}
                      className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} ${
                        sourceLangActive
                          ? TTS_SEGMENTED_BUTTON_ACTIVE_CLASS
                          : TTS_SEGMENTED_BUTTON_INACTIVE_CLASS
                      }`}
                    >
                      {sourceLangStatus && (
                        <span
                          className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(sourceLangStatus)}`}
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate">{translate("听原文")}</span>
                    </button>
                    <button
                      type="button"
                      aria-pressed={!sourceLangActive}
                      title={
                        translatedLangStatus
                          ? `${translate("听译文")} · ${formatPackStatusLabel(translatedLangStatus)}`
                          : translate("听译文")
                      }
                      onClick={() => {
                        if (cloudConnected && offline.languageChoices.includes(singleTranslatedChoice)) {
                          offline.handleSelectLanguage(singleTranslatedChoice);
                        } else {
                          triggerHaptic('selection');
                        }
                        onSwitchNarrationLanguage?.(singleTranslatedChoice);
                      }}
                      className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} ${
                        !sourceLangActive
                          ? TTS_SEGMENTED_BUTTON_ACTIVE_CLASS
                          : TTS_SEGMENTED_BUTTON_INACTIVE_CLASS
                      }`}
                    >
                      {translatedLangStatus && (
                        <span
                          className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(translatedLangStatus)}`}
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate">{translate("听译文")}</span>
                    </button>
                  </div>
                )}
              </>
            )}

            {showEngineSwitch && (
              <>
                <span className={TTS_CONTROL_LABEL_CLASS}>
                  {cloudConnected || showQwen3Engine ? translate("语音引擎") : translate("朗读方式")}
                </span>
                {showQwen3Engine ? (
                  <div
                    role="group"
                    aria-label={translate("语音引擎")}
                    className={`${TTS_SEGMENTED_TRACK_CLASS} grid-cols-3`}
                  >
                    <button
                      type="button"
                      aria-pressed={activeEngine === 'edge'}
                      title={
                        edgeEngineStatus
                          ? `${translate("微软 Edge")} · ${formatPackStatusLabel(edgeEngineStatus)}`
                          : translate("微软 Edge")
                      }
                      onClick={() => handleEngineClick('edge')}
                      className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} px-1.5 ${
                        activeEngine === 'edge'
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
                      disabled={!offline.zipVoiceAllowed}
                      aria-pressed={activeEngine === 'local_zipvoice' && activeLocalVariant !== 'qwen3'}
                      title={
                        zipVoiceEngineStatus
                          ? `${translate("本地 ZipVoice")} · ${formatPackStatusLabel(zipVoiceEngineStatus)}`
                          : translate("本地 ZipVoice")
                      }
                      onClick={() => handleEngineClick('local_zipvoice', 'fp32')}
                      className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} px-1.5 ${
                        !offline.zipVoiceAllowed
                          ? TTS_SEGMENTED_BUTTON_DISABLED_CLASS
                          : activeEngine === 'local_zipvoice' && activeLocalVariant !== 'qwen3'
                            ? TTS_SEGMENTED_BUTTON_ACTIVE_CLASS
                            : TTS_SEGMENTED_BUTTON_INACTIVE_CLASS
                      } ${localTtsSupported && !zipVoiceReady ? 'opacity-65' : ''}`}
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
                      disabled={!offline.qwen3Allowed}
                      aria-pressed={activeEngine === 'local_zipvoice' && activeLocalVariant === 'qwen3'}
                      title={
                        qwen3EngineStatus
                          ? `${translate("本地 Qwen3")} · ${formatPackStatusLabel(qwen3EngineStatus)}`
                          : translate("本地 Qwen3")
                      }
                      onClick={() => handleEngineClick('local_zipvoice', 'qwen3')}
                      className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} px-1.5 ${
                        !offline.qwen3Allowed
                          ? TTS_SEGMENTED_BUTTON_DISABLED_CLASS
                          : activeEngine === 'local_zipvoice' && activeLocalVariant === 'qwen3'
                            ? TTS_SEGMENTED_BUTTON_ACTIVE_CLASS
                            : TTS_SEGMENTED_BUTTON_INACTIVE_CLASS
                      } ${localTtsSupported && !qwen3Ready ? 'opacity-65' : ''}`}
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
                    aria-label={cloudConnected ? translate("语音引擎") : translate("朗读方式")}
                    className={`${TTS_SEGMENTED_TRACK_CLASS} grid-cols-2`}
                  >
                    <button
                      type="button"
                      aria-pressed={activeEngine === 'edge'}
                      title={
                        edgeEngineStatus
                          ? `${edgeEngineLabel} · ${formatPackStatusLabel(edgeEngineStatus)}`
                          : edgeEngineLabel
                      }
                      onClick={() => handleEngineClick('edge')}
                      className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} ${
                        activeEngine === 'edge'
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
                      <span className="truncate">{edgeEngineLabel}</span>
                    </button>
                    <button
                      type="button"
                      disabled={!offline.localZipVoiceAllowed}
                      aria-pressed={activeEngine === 'local_zipvoice'}
                      title={
                        localEngineStatus
                          ? `${localEngineLabel} · ${formatPackStatusLabel(localEngineStatus)}`
                          : localEngineLabel
                      }
                      onClick={() => handleEngineClick('local_zipvoice')}
                      className={`${TTS_SEGMENTED_BUTTON_BASE_CLASS} ${
                        !offline.localZipVoiceAllowed
                          ? TTS_SEGMENTED_BUTTON_DISABLED_CLASS
                          : activeEngine === 'local_zipvoice'
                            ? TTS_SEGMENTED_BUTTON_ACTIVE_CLASS
                            : TTS_SEGMENTED_BUTTON_INACTIVE_CLASS
                      } ${localTtsSupported && !localTtsReady ? 'opacity-65' : ''}`}
                    >
                      {localEngineStatus && (
                        <span
                          className={`size-[5px] shrink-0 rounded-full ${packStatusDotClass(localEngineStatus)}`}
                          aria-hidden="true"
                        />
                      )}
                      <span className="truncate">{localEngineLabel}</span>
                    </button>
                  </div>
                )}
              </>
            )}

            {showQualityRow && (
              <>
                <span className={TTS_CONTROL_LABEL_CLASS}>{translate("合成音质")}</span>
                <div
                  role="group"
                  aria-label={translate("合成音质")}
                  className={`${TTS_SEGMENTED_TRACK_CLASS} grid-cols-3`}
                >
                  {(['fast', 'balanced', 'high'] as const).map((quality) => {
                    const active = offline.selectedQuality === quality;
                    const qualityStatus = offline.getQualityPackStatus(quality);
                    const label =
                      quality === 'fast'
                        ? translate("快速")
                        : quality === 'high'
                          ? translate("高清")
                          : translate("均衡");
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
                          offline.setSelectedQuality(quality);
                          onSelectLocalQuality?.(quality);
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
      )}

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1.5">
        <div role="group" aria-label={translate("朗读音色")} className="space-y-2">
          {offline.voiceSelectOptions.extra.length > 0 && (
            <div className="space-y-0.5">
              {offline.voiceSelectOptions.extra.map((voice) => {
                const active = isVoiceActive(voice.id);
                const packInfo = cloudConnected ? offline.getVoicePackInfo(voice.id) : null;
                return (
                  <button
                    key={voice.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleVoiceSelect(voice.id)}
                    className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                      active
                        ? 'font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-menu-hover)]'
                        : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-menu-hover)] hover:text-[var(--plip-ink)]'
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
          {offline.voiceSelectOptions.groups.map((group) => (
            <div key={group.label} className="space-y-0.5">
              <div className="px-2.5 py-1 text-[11px] font-medium text-[var(--plip-ink-muted)]">
                {group.label}
              </div>
              {group.voices.map((voice) => {
                const active = isVoiceActive(voice.id);
                const packInfo = cloudConnected ? offline.getVoicePackInfo(voice.id) : null;
                return (
                  <button
                    key={voice.id}
                    type="button"
                    aria-pressed={active}
                    onClick={() => handleVoiceSelect(voice.id)}
                    className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors ${
                      active
                        ? 'font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-menu-hover)]'
                        : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-menu-hover)] hover:text-[var(--plip-ink)]'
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

      {cloudConnected ? (
        <OfflinePackActionFooter
          state={offline}
          voiceLabel={voiceName || ''}
          ttsSettings={ttsSettings}
          localTtsSupported={localTtsSupported}
          narrationLanguage={narrationLanguage}
          canApplyPack={canApplyPack}
          showCloudRefresh
          className="shrink-0 space-y-1.5 bg-[var(--plip-surface-muted)] px-3 py-2"
        />
      ) : handheld && activeEngine === 'local_zipvoice' ? (
        <div className="shrink-0 bg-[var(--plip-surface-muted)] px-3 py-2 text-center text-[11px] leading-[1.45] text-[var(--plip-ink-muted)]">
          {translate('连接云盘同步后，可由桌面端按此参数制作离线语音并同步到手机。')}
        </div>
      ) : null}
    </>
  );
});

export const MiniPlayerBar = memo(function MiniPlayerBar({
  book,
  chapterTitle,
  currentSentence,
  voiceName,
  ttsSettings,
  localTtsSupported = false,
  localTtsReady = false,
  localTtsModelVariant = 'compact',
  localTtsQwen3Supported = false,
  localTtsInstalledVariants,
  narrationLanguage = null,
  activeLanguage = null,
  sleepTimer = 0,
  sleepRemainingSec = 0,
  status,
  rate,
  inReader = false,
  inReaderToolbar = false,
  desktopOnly = false,
  onExpand,
  onTogglePlay,
  onSkipSeconds,
  onCycleRate,
  onCycleSleep,
  onSelectEngine,
  onSelectEdgeVoice,
  onSelectLocalVoice,
  onSelectLocalQuality,
  onSwitchNarrationLanguage,
  onStop,
}: MiniPlayerBarProps) {
  const closing = useMotionClosing();
  const cloudConnected = useCloudDriveConnected();
  const [voiceMenuOpen, setVoiceMenuOpen] = useState(false);
  const [targetLanguage, setTargetLanguage] = useState<TranslationLanguage>('zh-CN');
  const containerRef = useRef<HTMLDivElement>(null);
  const voicePopoverRef = useRef<HTMLDivElement>(null);
  const voiceDesktopTriggerRef = useRef<HTMLButtonElement>(null);
  const voiceMobileTriggerRef = useRef<HTMLButtonElement>(null);

  const canSwitchVoice = Boolean(ttsSettings && (onSelectEdgeVoice || onSelectLocalVoice || onSwitchNarrationLanguage));
  const menuOpen = voiceMenuOpen && !closing;

  useEffect(() => {
    if (!menuOpen) return;
    let active = true;
    void Promise.all([
      getBookTranslationPreferences(book.id).catch(() => undefined),
      getDefaultTranslationPreferences().catch(() => undefined),
    ]).then(([bookPrefs, defaultPrefs]) => {
      if (!active) return;
      const defaultLang = defaultPrefs?.language && defaultPrefs.language !== 'auto' ? defaultPrefs.language : undefined;
      setTargetLanguage(narrationLanguage ?? bookPrefs?.language ?? defaultLang ?? 'zh-CN');
    });
    return () => { active = false; };
  }, [book.id, menuOpen, narrationLanguage]);

  useOutsideDismiss({
    open: menuOpen,
    onDismiss: () => setVoiceMenuOpen(false),
    isInside: (target) =>
      Boolean(
        voicePopoverRef.current?.contains(target) ||
        voiceDesktopTriggerRef.current?.contains(target) ||
        voiceMobileTriggerRef.current?.contains(target),
      ),
    ignoreEscape: () => Boolean(!containerRef.current || containerRef.current.closest('[inert]')),
  });

  const displayVoiceLabel = voiceName ? (formatAudiobookVoiceLabel(voiceName) || voiceName) : '';

  const sleepBadge =
    sleepTimer > 0 && sleepRemainingSec > 0
      ? translate("{value1}分", { value1: Math.ceil(sleepRemainingSec / 60) })
      : sleepTimer === -1
      ? translate("本章")
      : translate("定时");

  const closeVoiceMenu = useCallback(() => setVoiceMenuOpen(false), []);

  return (
    <div
      ref={containerRef}
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-mini-player pointer-events-none relative z-[var(--plip-z-hud)] ${desktopOnly ? 'hidden pointer-fine:md:flex' : 'flex'} justify-center ${
        inReaderToolbar
          ? 'w-full max-w-[430px] md:max-w-[460px] pointer-fine:md:max-w-[600px]'
          : 'px-3.5 sm:px-6'
      } ${
        inReader && !inReaderToolbar
          ? 'plip-safe-x shrink-0 bg-[var(--plip-paper)] pt-2 pb-[max(14px,var(--plip-safe-bottom))] sm:pb-[max(16px,var(--plip-safe-bottom))]'
          : ''
      }`}
    >
      <div className="@container/player pointer-events-auto relative z-[1] w-full max-w-[430px] md:max-w-[460px] pointer-fine:md:max-w-[600px]">
        <PopoverPresence>{menuOpen && ttsSettings ? (
          <div
            ref={voicePopoverRef}
            role="dialog"
            aria-label={translate("切换语音与音色")}
            className="plip-voice-popover absolute inset-x-0 bottom-[calc(100%+12px)] flex max-h-[min(calc(100dvh-15rem),28rem)] flex-col overflow-hidden rounded-[14px] @[540px]/player:left-auto @[540px]/player:right-2 @[540px]/player:w-[21.5rem] @[540px]/player:max-h-[min(calc(100dvh-9rem),30rem)]"
          >
            <MiniPlayerVoicePopover
              book={book}
              voiceName={voiceName}
              ttsSettings={ttsSettings}
              localTtsSupported={localTtsSupported}
              localTtsReady={localTtsReady}
              localTtsModelVariant={localTtsModelVariant}
              localTtsQwen3Supported={localTtsQwen3Supported}
              localTtsInstalledVariants={localTtsInstalledVariants}
              narrationLanguage={narrationLanguage}
              activeLanguage={activeLanguage}
              targetLanguage={targetLanguage}
              cloudConnected={cloudConnected}
              onSelectEngine={onSelectEngine}
              onSelectEdgeVoice={onSelectEdgeVoice}
              onSelectLocalVoice={onSelectLocalVoice}
              onSelectLocalQuality={onSelectLocalQuality}
              onSwitchNarrationLanguage={onSwitchNarrationLanguage}
              onClose={closeVoiceMenu}
            />
          </div>
        ) : null}</PopoverPresence>

        <div data-motion-state={closing ? 'closing' : 'open'} className="plip-motion-popover plip-mini-player-card relative w-full overflow-hidden rounded-2xl">
          <div className="flex items-center justify-between gap-2 px-3 py-2 @[540px]/player:gap-3 @[540px]/player:px-3.5 @[540px]/player:py-2.5">
            <button
              onClick={onExpand}
              aria-label={inReader ? translate("定位《{title}》当前朗读位置", { title: book.title }) : translate("打开《{title}》阅读页", { title: book.title })}
              title={inReader ? translate("定位到当前朗读位置") : undefined}
              className="group flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left @[540px]/player:min-h-0 @[540px]/player:gap-2.5"
            >
              <div className="relative shrink-0">
                <BookCover book={book} size="thumb" className="shrink-0" />
                {status === 'playing' && (
                  <span className="absolute -right-1 -bottom-1 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--plip-accent)] text-[var(--plip-on-accent)] shadow-[0_0_0_2px_var(--plip-surface)]">
                    <span
                      className="flex h-2.5 w-2.5 items-end justify-center gap-[1.5px]"
                      style={{ contain: 'strict', willChange: 'transform' }}
                    >
                      <span className="plip-eq-bar !w-[2px] !h-[7px]" />
                      <span className="plip-eq-bar !w-[2px] !h-[10px]" />
                      <span className="plip-eq-bar !w-[2px] !h-[6px]" />
                    </span>
                  </span>
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[13px] font-semibold tracking-[-0.01em] text-[var(--plip-ink)] transition-colors group-hover:text-[var(--plip-accent)]">
                    {book.title}
                  </span>
                  {chapterTitle && (
                    <span className="hidden @[620px]/player:inline shrink-0 text-[11.5px] text-[var(--plip-ink-muted)] truncate max-w-[160px]">
                      · {chapterTitle}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 truncate text-[11.5px] text-[var(--plip-ink-soft)]">
                  {currentSentence?.text || (inReader ? chapterTitle : translate("点击进入阅读页定位当前朗读"))}
                </p>
              </div>
            </button>

            <div className="flex shrink-0 items-center gap-1 @[540px]/player:gap-1.5">
              {displayVoiceLabel && canSwitchVoice && (
                <button
                  ref={voiceDesktopTriggerRef}
                  type="button"
                  aria-expanded={menuOpen}
                  aria-label={translate("切换语音与音色")}
                  title={voiceName || translate("切换语音与音色")}
                  onClick={() => {
                    triggerHaptic('selection');
                    setVoiceMenuOpen((open) => !open);
                  }}
                  className={`plip-nav-hit plip-press-control relative hidden @[540px]/player:inline-flex h-7 max-w-[144px] items-center gap-1 rounded-[var(--plip-control-radius-md)] px-2 text-[11.5px] font-medium transition cursor-pointer ${
                    menuOpen
                      ? 'bg-[var(--plip-accent-soft-solid-hover)] text-[var(--plip-accent)]'
                      : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
                  }`}
                >
                  <AudioLines className="size-3.5 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                  <span className="truncate">{displayVoiceLabel}</span>
                  <ChevronUpDown className="size-3.5 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                </button>
              )}

              {onCycleRate && (
                <button
                  onClick={() => {
                    triggerHaptic('selection');
                    onCycleRate();
                  }}
                  title={translate("点击切换听书倍速")}
                  aria-label={translate("切换听书倍速")}
                  className="plip-nav-hit plip-press-control relative hidden @[540px]/player:inline-flex h-7 items-center rounded-[var(--plip-control-radius-md)] bg-[var(--plip-surface-muted)] px-2 font-mono text-[11px] font-medium tabular-nums text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
                >
                  {rate.toFixed(rate % 1 === 0 ? 1 : 2)}x
                </button>
              )}

              {onCycleSleep && (
                <button
                  onClick={() => {
                    triggerHaptic('selection');
                    onCycleSleep();
                  }}
                  title={translate("点击切换睡前定时")}
                  aria-label={translate("切换睡前定时")}
                  className={`plip-nav-hit plip-press-control relative hidden @[540px]/player:inline-flex h-7 items-center gap-1 rounded-[var(--plip-control-radius-md)] px-2 text-[11.5px] font-medium transition cursor-pointer ${
                    sleepTimer !== 0
                      ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)]'
                      : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]'
                  }`}
                >
                  <Clock className="size-3.5" aria-hidden="true" />
                  <span>{sleepBadge}</span>
                </button>
              )}

              {onSkipSeconds && (
                <button
                  onClick={() => {
                    triggerHaptic('selection');
                    onSkipSeconds(-15);
                  }}
                  title={translate("快退 15 秒")}
                  aria-label={translate("快退 15 秒")}
                  className="plip-nav-hit relative flex size-10 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition-colors hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] @[540px]/player:size-8"
                >
                  <Rewind15 className="size-[22px] @[540px]/player:size-5" />
                </button>
              )}

              <button
                onClick={() => {
                  triggerHaptic('selection');
                  onTogglePlay();
                }}
                title={status === 'playing' || status === 'loading' ? translate("暂停") : translate("继续听书")}
                aria-label={status === 'playing' || status === 'loading' ? translate("暂停听书") : translate("继续听书")}
                className="plip-nav-hit group relative flex size-9 cursor-pointer items-center justify-center rounded-full"
              >
                <span className="grid size-8 place-items-center rounded-full bg-[var(--plip-accent)] text-[var(--plip-on-accent)] shadow-[0_2px_8px_-1px_color-mix(in_srgb,var(--plip-accent)_38%,transparent)] transition-colors group-hover:bg-[var(--plip-accent-hover)] @[540px]/player:size-8.5">
                  <span className="grid place-items-center" aria-hidden="true">
                    {status === 'loading' ? (
                      <Loader2 className="size-4 motion-safe:animate-spin" />
                    ) : status === 'playing' ? (
                      <Pause className="size-4" />
                    ) : (
                      <Play className="ml-0.5 size-[15px]" />
                    )}
                  </span>
                </span>
              </button>

              {onSkipSeconds && (
                <button
                  onClick={() => {
                    triggerHaptic('selection');
                    onSkipSeconds(15);
                  }}
                  title={translate("快进 15 秒")}
                  aria-label={translate("快进 15 秒")}
                  className="plip-nav-hit relative flex size-10 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition-colors hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] @[540px]/player:size-8"
                >
                  <Forward15 className="size-[22px] @[540px]/player:size-5" />
                </button>
              )}

              <button
                type="button"
                onClick={() => {
                  triggerHaptic('selection');
                  onStop();
                }}
                title={translate("退出听书")}
                aria-label={translate("退出听书")}
                className="plip-close-button grid shrink-0 cursor-pointer place-items-center text-[var(--plip-ink-muted)] transition-colors hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
              >
                <X aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Compact secondary control strip: full-width voice/engine pill + rate & sleep timer */}
          {((displayVoiceLabel && canSwitchVoice) || onCycleRate || onCycleSleep) && (
            <div className="flex items-center justify-between gap-2 px-3 pt-0.5 pb-2 @[540px]/player:hidden">
              <div className="min-w-0 flex-1">
                {displayVoiceLabel && canSwitchVoice && (
                  <button
                    ref={voiceMobileTriggerRef}
                    type="button"
                    aria-expanded={menuOpen}
                    aria-label={translate("切换语音与音色")}
                    title={voiceName || translate("切换语音与音色")}
                    onClick={() => {
                      triggerHaptic('selection');
                      setVoiceMenuOpen((open) => !open);
                    }}
                    className={`plip-nav-hit plip-press-control relative inline-flex h-7 max-w-full items-center gap-1 rounded-[var(--plip-control-radius-md)] px-2.5 text-[11.5px] font-medium transition cursor-pointer ${
                      menuOpen
                        ? 'bg-[var(--plip-accent-soft-solid-hover)] text-[var(--plip-accent)]'
                        : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] active:bg-[var(--plip-surface-hover)]'
                    }`}
                  >
                    <AudioLines className="size-3.5 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                    <span className="truncate">{displayVoiceLabel}</span>
                    <ChevronUpDown className="size-3.5 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                  </button>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {onCycleRate && (
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      onCycleRate();
                    }}
                    aria-label={translate("切换听书倍速")}
                    className="plip-nav-hit plip-press-control relative inline-flex h-7 items-center rounded-[var(--plip-control-radius-md)] bg-[var(--plip-surface-muted)] px-2.5 font-mono text-[11px] font-medium tabular-nums text-[var(--plip-ink-soft)] active:bg-[var(--plip-surface-hover)] cursor-pointer"
                  >
                    {rate.toFixed(rate % 1 === 0 ? 1 : 2)}x
                  </button>
                )}
                {onCycleSleep && (
                  <button
                    type="button"
                    onClick={() => {
                      triggerHaptic('selection');
                      onCycleSleep();
                    }}
                    aria-label={translate("切换睡前定时")}
                    className={`plip-nav-hit plip-press-control relative inline-flex h-7 items-center gap-1 rounded-[var(--plip-control-radius-md)] px-2.5 text-[11.5px] font-medium transition cursor-pointer ${
                      sleepTimer !== 0
                        ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)]'
                        : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] active:bg-[var(--plip-surface-hover)]'
                    }`}
                  >
                    <Clock className="size-3.5" aria-hidden="true" />
                    <span>{sleepBadge}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
