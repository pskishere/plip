import { memo, useMemo, useState } from 'react';
import { speechModelDownload } from '../../hooks/useOfflineModelDownload';
import { EDGE_NEURAL_VOICES } from '../../lib/audio/edgeVoices';
import {
  getLocalVoiceById,
  isQwen3LocalVoice,
  LOCAL_EN_VOICES,
  LOCAL_QWEN3_VOICES,
  LOCAL_ZH_VOICES,
  type LocalVoiceLang,
} from '../../lib/audio/localVoices';
import { localizeLabel, translate } from '../../lib/i18n';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import { isTauriApp, setLocalTtsModelVariant } from '../../lib/native/tauriBridge';
import {
  DEFAULT_TTS_SETTINGS,
  type EdgeTtsStatus,
  type EdgeVoiceLang,
  type LocalTtsModelVariant,
  type LocalTtsProgress,
  type LocalTtsQuality,
  type LocalTtsStatus,
  type TtsSentencePauseMs,
  type TtsSettings,
} from '../../types/book';
import { Download, Headphones, Sliders, Volume2 } from '../icons/IconfontIcons';
import { OfflineResourceList, type OfflineResourceItem } from './OfflineResourceList';
import { SegmentedControl } from '../common/SegmentedControl';
import { SelectMenu, type SelectMenuOption } from '../common/SelectMenu';
import { SettingsModule } from './SettingsModule';

const PREVIEW_ICON_BUTTON_CLASS =
  'plip-press-control plip-nav-hit relative grid size-[var(--plip-control-h-md)] shrink-0 place-items-center rounded-[var(--plip-control-radius-md)] bg-[var(--plip-ctrl-fill)] text-[var(--plip-ink-soft)] transition-colors enabled:cursor-pointer enabled:hover:bg-[var(--plip-accent-soft-solid)] enabled:hover:text-[var(--plip-accent)] disabled:opacity-35';

const SPEECH_RATE_PRESETS = [0.75, 0.85, 1, 1.25, 1.5, 2] as const;
type SpeechRatePreset = (typeof SPEECH_RATE_PRESETS)[number];
type SpeechRateOptionValue = `${SpeechRatePreset}`;

const SPEECH_RATE_OPTIONS: ReadonlyArray<{ value: SpeechRateOptionValue; label: string }> =
  SPEECH_RATE_PRESETS.map((rate) => ({
    value: `${rate}` as SpeechRateOptionValue,
    label: `${rate}x`,
  }));

export interface VoiceSettingsSectionProps {
  handheld: boolean;
  cloudConnected?: boolean;
  ttsSettings: TtsSettings;
  edgeStatus: EdgeTtsStatus;
  localTtsStatus: LocalTtsStatus;
  localTtsProgress: LocalTtsProgress | null;
  localTtsError: string | null;
  onUpdateTtsSettings: (patch: Partial<TtsSettings>) => void;
  onPreviewEdgeVoice: (voiceId: string, lang: EdgeVoiceLang) => void;
  onInstallLocalTts: () => Promise<void>;
  onRemoveLocalTts: (variant?: LocalTtsModelVariant) => Promise<void>;
  onImportLocalVoicePrompt?: () => Promise<void>;
  onPreviewLocalVoice: (voiceId: string, lang?: LocalVoiceLang) => void;
}

export const VoiceSettingsSection = memo(function VoiceSettingsSection({
  handheld,
  cloudConnected = false,
  ttsSettings,
  edgeStatus,
  localTtsStatus,
  localTtsProgress,
  localTtsError,
  onUpdateTtsSettings,
  onPreviewEdgeVoice,
  onInstallLocalTts,
  onRemoveLocalTts,
  onPreviewLocalVoice,
}: VoiceSettingsSectionProps) {
  const [modelSwitchError, setModelSwitchError] = useState<string | null>(null);
  const [switchingVariant, setSwitchingVariant] = useState<LocalTtsModelVariant | null>(null);

  const selectedEdgeVoice = useMemo(
    () => EDGE_NEURAL_VOICES.find((voice) => voice.id === ttsSettings.edgeVoice) ?? EDGE_NEURAL_VOICES[0],
    [ttsSettings.edgeVoice],
  );
  const edgeVoiceOptions = useMemo<SelectMenuOption<string>[]>(() => {
    const order = ['english', 'featured', 'dialect', 'japanese', 'korean', 'international'] as const;
    const ordered = order.flatMap((category) => EDGE_NEURAL_VOICES.filter((voice) => voice.category === category));
    return ordered.map((voice) => {
      const name = localizeLabel(voice.name);
      const tagline = localizeLabel(voice.tagline);
      const shortHint = !name.includes('·') && !name.includes('（') && !name.includes('(')
        ? tagline.split(' · ')[0]
        : '';
      return {
        value: voice.id,
        label: shortHint ? `${name} · ${shortHint}` : name,
      };
    });
  }, []);

  const resolvedZhCandidate = getLocalVoiceById(ttsSettings.localVoice);
  const selectedLocalZhVoice = useMemo(
    () => LOCAL_ZH_VOICES.find((voice) => voice.id === resolvedZhCandidate.id) ?? LOCAL_ZH_VOICES[0],
    [resolvedZhCandidate.id],
  );
  const activeLocalEnVoice = ttsSettings.localEnglishVoice ?? 'british-male';
  const selectedLocalEnVoice = useMemo(
    () => LOCAL_EN_VOICES.find((voice) => voice.id === activeLocalEnVoice) ?? LOCAL_EN_VOICES[0],
    [activeLocalEnVoice],
  );
  const activeVariant: LocalTtsModelVariant = handheld
    ? (ttsSettings.localModelVariant === 'qwen3' ? 'qwen3' : 'fp32')
    : (localTtsStatus.modelVariant === 'qwen3' ? 'qwen3' : 'fp32');
  const isQwen3Active = activeVariant === 'qwen3';
  const activeQwenVoice = isQwen3LocalVoice(ttsSettings.localQwenVoice)
    ? ttsSettings.localQwenVoice!
    : (DEFAULT_TTS_SETTINGS.localQwenVoice ?? 'serena');
  const selectedQwenVoice = useMemo(
    () => LOCAL_QWEN3_VOICES.find((voice) => voice.id === activeQwenVoice) ?? LOCAL_QWEN3_VOICES[0],
    [activeQwenVoice],
  );
  const qwenVoiceOptions = useMemo<SelectMenuOption<string>[]>(
    () => LOCAL_QWEN3_VOICES.map((voice) => ({ value: voice.id, label: localizeLabel(voice.name) })),
    [],
  );
  const localZhVoiceOptions = useMemo<SelectMenuOption<string>[]>(
    () => LOCAL_ZH_VOICES.map((voice) => ({ value: voice.id, label: localizeLabel(voice.name) })),
    [],
  );
  const localEnVoiceOptions = useMemo<SelectMenuOption<string>[]>(
    () => LOCAL_EN_VOICES.map((voice) => ({ value: voice.id, label: localizeLabel(voice.name) })),
    [],
  );

  const selectedRatePreset = useMemo<SpeechRateOptionValue>(() => {
    let best: SpeechRatePreset = 1;
    let minDiff = Infinity;
    for (const preset of SPEECH_RATE_PRESETS) {
      const diff = Math.abs(ttsSettings.rate - preset);
      if (diff < minDiff) {
        minDiff = diff;
        best = preset;
      }
    }
    return `${best}` as SpeechRateOptionValue;
  }, [ttsSettings.rate]);

  const showingSpeechInstallCard =
    !handheld && ttsSettings.engine === 'local_zipvoice' && localTtsStatus.supported && !localTtsStatus.ready;
  const offlineSpeechItems: OfflineResourceItem[] = [];
  if (!handheld) {
    const installedSet = new Set<LocalTtsModelVariant>(
      localTtsStatus.installedVariants !== undefined
        ? localTtsStatus.installedVariants
        : localTtsStatus.modelReady
          ? [activeVariant]
          : [],
    );
    const variantEntries: readonly { id: LocalTtsModelVariant; name: string; detail: string }[] = [
      { id: 'fp32', name: translate('离线语音 ZipVoice'), detail: '455 MB' },
      { id: 'qwen3', name: translate('离线语音 Qwen3 0.6B'), detail: '948 MB' },
    ];
    for (const variant of variantEntries) {
      if (installedSet.has(variant.id)) {
        offlineSpeechItems.push({
          id: `zipvoice:${variant.id}`,
          name: variant.name,
          detail: variant.detail,
          busy: false,
          disabled: localTtsStatus.installing,
          remove: () => onRemoveLocalTts(variant.id),
        });
      } else if (localTtsStatus.installing && activeVariant === variant.id && !showingSpeechInstallCard) {
        offlineSpeechItems.push({
          id: `zipvoice:${variant.id}`,
          name: variant.name,
          detail: variant.detail,
          busy: true,
          progress: localTtsProgress,
          remove: () => onRemoveLocalTts(variant.id),
        });
      }
    }
    if (
      offlineSpeechItems.length === 0
      && !localTtsStatus.installing
      && (localTtsStatus.removable ?? false)
    ) {
      offlineSpeechItems.push({
        id: 'zipvoice',
        name: translate('离线语音'),
        remove: () => onRemoveLocalTts(),
      });
    }
  }

  const engineAction = (handheld || localTtsStatus.supported) ? (
    <SegmentedControl<'edge' | 'local_zipvoice'>
      ariaLabel={translate('语音朗读')}
      value={ttsSettings.engine === 'local_zipvoice' ? 'local_zipvoice' : 'edge'}
      onChange={(engine) =>
        onUpdateTtsSettings(
          engine === 'local_zipvoice'
            ? { engine, localModelVariant: activeVariant }
            : { engine },
        )
      }
      options={[
        { value: 'edge', label: translate('微软在线语音') },
        { value: 'local_zipvoice', label: translate('本地离线语音') },
      ]}
    />
  ) : undefined;

  return (
    <>
      <SettingsModule
        icon={Headphones}
        label={translate('语音朗读')}
        titleId="profile-voice-title"
        action={engineAction}
      >
        <div className="space-y-3.5">
          {!handheld && !localTtsStatus.supported && (
            <div className="space-y-1">
              <span className="plip-set-subhead block">{translate('本地离线语音')}</span>
              <p className="text-[12px] leading-relaxed text-[var(--plip-ink-muted)]">
                {isTauriApp()
                  ? translate('当前版本暂不支持离线朗读。')
                  : translate('离线语音仅支持桌面端应用。')}
              </p>
            </div>
          )}

          {ttsSettings.engine === 'local_zipvoice' && (handheld || localTtsStatus.supported) ? (
            <div className="space-y-3.5">
              {handheld && (
                <p className="text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
                  {cloudConnected
                    ? translate('由桌面端按此参数制作离线语音并同步到手机，未生成章节自动使用微软在线语音。')
                    : translate('连接云盘同步后，可由桌面端按此参数制作离线语音并同步到手机。')}
                </p>
              )}

              {(handheld || localTtsStatus.qwen3Supported) && (
                <div className="space-y-1">
                  <div className="plip-set-row">
                    <span className="plip-set-subhead">{translate('离线语音版本')}</span>
                    <SegmentedControl<LocalTtsModelVariant>
                      ariaLabel={translate('离线语音版本')}
                      value={activeVariant}
                      onChange={(nextVariant) => {
                        if (nextVariant === activeVariant) return;
                        if (handheld) {
                          onUpdateTtsSettings({ localModelVariant: nextVariant });
                          return;
                        }
                        if (localTtsStatus.installing || switchingVariant !== null) return;
                        setModelSwitchError(null);
                        setSwitchingVariant(nextVariant);
                        void setLocalTtsModelVariant(nextVariant)
                          .then((nextStatus) => {
                            speechModelDownload.applyStatus(nextStatus);
                            onUpdateTtsSettings({ localModelVariant: nextVariant });
                          })
                          .catch((err) => setModelSwitchError(localizeNativeError(err) || translate('切换版本失败')))
                          .finally(() => setSwitchingVariant(null));
                      }}
                      options={[
                        { value: 'fp32', label: 'ZipVoice', disabled: !handheld && (localTtsStatus.installing || switchingVariant !== null) },
                        { value: 'qwen3', label: 'Qwen3 0.6B', disabled: !handheld && (localTtsStatus.installing || switchingVariant !== null) },
                      ]}
                    />
                  </div>
                  {modelSwitchError && (
                    <p role="alert" className="text-[11px] text-[var(--plip-danger)]">{modelSwitchError}</p>
                  )}
                </div>
              )}

              {!handheld && !localTtsStatus.ready ? (
                <div className="plip-set-inset-box space-y-2.5 p-3 text-xs">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="font-medium text-[var(--plip-ink)]">
                        {activeVariant === 'qwen3'
                          ? translate('离线语音 Qwen3 0.6B')
                          : translate('离线语音 ZipVoice')}
                      </p>
                      <p className="text-[11.5px] leading-relaxed text-[var(--plip-ink-soft)]">
                        {localTtsProgress?.message || localTtsStatus.message || translate('首次使用需下载离线语音模型。')}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={localTtsStatus.installing}
                      onClick={() => void onInstallLocalTts()}
                      data-variant="primary"
                      data-size="sm"
                      className="plip-btn plip-press-control plip-nav-hit relative"
                    >
                      {localTtsStatus.installing ? translate('正在下载…') : translate('下载离线语音')}
                    </button>
                  </div>
                  {localTtsProgress && (
                    <div className="flex items-center gap-2.5">
                      <div className="plip-set-prog flex-1">
                        <div
                          style={{ width: `${Math.max(4, Math.round(localTtsProgress.progress * 100))}%` }}
                        />
                      </div>
                      <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
                        {Math.round(localTtsProgress.progress * 100)}%
                      </span>
                    </div>
                  )}
                  {localTtsError && (
                    <p role="alert" className="text-[11px] text-[var(--plip-danger)]">{localTtsError}</p>
                  )}
                </div>
              ) : isQwen3Active ? (
                <div className="plip-set-row" data-nowrap="true">
                  <span className="plip-set-subhead shrink-0">{translate('朗读音色')}</span>
                  <div className="flex min-w-0 items-center justify-end gap-1.5">
                    <SelectMenu<string>
                      label={translate('朗读音色')}
                      size="md"
                      value={selectedQwenVoice.id}
                      options={qwenVoiceOptions}
                      onChange={(localQwenVoice) => onUpdateTtsSettings({ localQwenVoice, localModelVariant: 'qwen3' })}
                      className="plip-settings-select plip-provider-select min-w-[9.5rem] max-w-[14rem] sm:max-w-[17rem]"
                    />
                    {!handheld && (
                      <button
                        type="button"
                        aria-label={translate('试听 {name}', { name: localizeLabel(selectedQwenVoice.name) })}
                        title={translate('试听 {name}', { name: localizeLabel(selectedQwenVoice.name) })}
                        onClick={() => onPreviewLocalVoice(selectedQwenVoice.id, selectedQwenVoice.lang)}
                        className={PREVIEW_ICON_BUTTON_CLASS}
                      >
                        <Volume2 className="size-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                <>
                  <div className="plip-set-row" data-nowrap="true">
                    <span className="plip-set-subhead shrink-0">{translate('中文音色')}</span>
                    <div className="flex min-w-0 items-center justify-end gap-1.5">
                      <SelectMenu<string>
                        label={translate('中文音色')}
                        size="md"
                        value={selectedLocalZhVoice.id}
                        options={localZhVoiceOptions}
                        onChange={(localVoice) => onUpdateTtsSettings({ localVoice, localModelVariant: 'fp32' })}
                        className="plip-settings-select plip-provider-select w-[9.5rem]"
                      />
                      {!handheld && (
                        <button
                          type="button"
                          aria-label={translate('试听 {name}', { name: localizeLabel(selectedLocalZhVoice.name) })}
                          title={translate('试听 {name}', { name: localizeLabel(selectedLocalZhVoice.name) })}
                          onClick={() => onPreviewLocalVoice(selectedLocalZhVoice.id, 'zh')}
                          className={PREVIEW_ICON_BUTTON_CLASS}
                        >
                          <Volume2 className="size-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="plip-set-row" data-nowrap="true">
                    <span className="plip-set-subhead shrink-0">{translate('英文音色')}</span>
                    <div className="flex min-w-0 items-center justify-end gap-1.5">
                      <SelectMenu<string>
                        label={translate('英文音色')}
                        size="md"
                        value={selectedLocalEnVoice.id}
                        options={localEnVoiceOptions}
                        onChange={(localEnglishVoice) => onUpdateTtsSettings({ localEnglishVoice, localModelVariant: 'fp32' })}
                        className="plip-settings-select plip-provider-select w-[9.5rem]"
                      />
                      {!handheld && (
                        <button
                          type="button"
                          aria-label={translate('试听 {name}', { name: localizeLabel(selectedLocalEnVoice.name) })}
                          title={translate('试听 {name}', { name: localizeLabel(selectedLocalEnVoice.name) })}
                          onClick={() => onPreviewLocalVoice(selectedLocalEnVoice.id, 'en')}
                          className={PREVIEW_ICON_BUTTON_CLASS}
                        >
                          <Volume2 className="size-3.5" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  </div>
                </>
              )}
            </div>
          ) : (
            <div className="space-y-2">
              {!edgeStatus.ready && (
                <p role="status" className="text-xs text-[var(--plip-ink-soft)]">
                  {translate('当前设备的微软语音不可用。')}
                </p>
              )}
              <div className="plip-set-row" data-nowrap="true">
                <span className="plip-set-subhead shrink-0">{translate('朗读音色')}</span>
                <div className="flex min-w-0 items-center justify-end gap-1.5">
                  <SelectMenu<string>
                    label={translate('朗读音色')}
                    size="md"
                    value={selectedEdgeVoice.id}
                    options={edgeVoiceOptions}
                    onChange={(edgeVoice) => onUpdateTtsSettings({ edgeVoice })}
                    className="plip-settings-select plip-provider-select min-w-[9.5rem] max-w-[14rem] sm:max-w-[17rem]"
                  />
                  <button
                    type="button"
                    disabled={!edgeStatus.ready}
                    aria-label={translate('试听 {name}', { name: localizeLabel(selectedEdgeVoice.name) })}
                    title={translate('试听 {name}', { name: localizeLabel(selectedEdgeVoice.name) })}
                    onClick={() => onPreviewEdgeVoice(selectedEdgeVoice.id, selectedEdgeVoice.lang)}
                    className={PREVIEW_ICON_BUTTON_CLASS}
                  >
                    <Volume2 className="size-3.5" aria-hidden="true" />
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      </SettingsModule>

      <SettingsModule
        icon={Sliders}
        label={translate('朗读设置')}
        titleId="profile-voice-prefs-title"
      >
        <div id="profile-voice-prefs" className="space-y-3.5">
          <div className="plip-set-row">
            <span className="plip-set-subhead shrink-0">{translate('默认语速')}</span>
            <SegmentedControl<SpeechRateOptionValue>
              ariaLabel={translate('默认语速')}
              value={selectedRatePreset}
              onChange={(value) => onUpdateTtsSettings({ rate: Number(value) })}
              options={SPEECH_RATE_OPTIONS}
              className="max-w-full overflow-x-auto"
              itemClassName="tabular-nums"
            />
          </div>

          <div className="plip-set-row">
            <span className="plip-set-subhead">{translate('句间停顿')}</span>
            <SegmentedControl<'0' | '120' | '300'>
              ariaLabel={translate('句间停顿')}
              value={String(ttsSettings.sentencePauseMs ?? 0) as '0' | '120' | '300'}
              onChange={(value) => onUpdateTtsSettings({ sentencePauseMs: Number(value) as TtsSentencePauseMs })}
              options={[
                { value: '0', label: translate('紧凑') },
                { value: '120', label: translate('标准') },
                { value: '300', label: translate('舒缓') },
              ]}
            />
          </div>

          {ttsSettings.engine === 'local_zipvoice' && !isQwen3Active && (handheld || (localTtsStatus.supported && localTtsStatus.ready)) && (
            <div className="plip-set-row">
              <span className="plip-set-subhead">{translate('离线语音质量')}</span>
              <SegmentedControl<LocalTtsQuality>
                ariaLabel={translate('离线语音质量')}
                value={ttsSettings.localQuality ?? 'balanced'}
                onChange={(localQuality) => onUpdateTtsSettings({ localQuality })}
                options={[
                  { value: 'fast', label: translate('流畅') },
                  { value: 'balanced', label: translate('均衡') },
                  { value: 'high', label: translate('高质') },
                ]}
              />
            </div>
          )}
        </div>
      </SettingsModule>

      {offlineSpeechItems.length > 0 && (
        <SettingsModule
          icon={Download}
          label={translate('本地离线语音')}
          titleId="profile-offline-speech-title"
        >
          <OfflineResourceList heading={translate('本地离线语音')} items={offlineSpeechItems} hideHeading />
        </SettingsModule>
      )}
    </>
  );
});
