import { memo, useEffect, useRef, useState } from 'react';
import { localizeLabel, translate } from '../../lib/i18n';
import {
  Check,
  ChevronDown,
  Clock,
  Forward15,
  Loader2,
  Pause,
  Play,
  Rewind15,
  Sparkles,
  X,
} from '../icons/IconfontIcons';
import type { BookMeta, TtsEngine, TtsSettings } from '../../types/book';
import type { TranslationLanguage } from '../../lib/ai/bookTranslation';
import { EDGE_NEURAL_VOICES } from '../../lib/audio/edgeVoices';
import {
  isCustomLocalVoice,
  LOCAL_EN_VOICES,
  LOCAL_ZH_VOICES,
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
import { BookCover } from '../common/BookCover';
import { useMotionClosing } from '../common/MotionPresence';
import { OfflineAudiobookPackSection } from './OfflineAudiobookPackSection';
import { useCloudDriveConnected } from '../../lib/cloudConnectionState';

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
  onSelectEngine?: (engine: TtsEngine) => void;
  onSelectEdgeVoice?: (voiceId: string) => void;
  onSelectLocalVoice?: (voiceId: string) => void;
  onSwitchNarrationLanguage?: (language: TranslationLanguage | null) => void;
  onStop: () => void;
}

export const MiniPlayerBar = memo(function MiniPlayerBar({
  book,
  chapterTitle,
  currentSentence,
  voiceName,
  ttsSettings,
  localTtsSupported = false,
  localTtsReady = false,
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
  onSwitchNarrationLanguage,
  onStop,
}: MiniPlayerBarProps) {
  const closing = useMotionClosing();
  const cloudConnected = useCloudDriveConnected();
  const [voiceMenuOpen, setVoiceMenuOpen] = useState(false);
  const [targetLanguage, setTargetLanguage] = useState<TranslationLanguage>('zh-CN');
  const containerRef = useRef<HTMLDivElement>(null);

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

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!containerRef.current?.contains(event.target as Node)) {
        setVoiceMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setVoiceMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const sleepBadge =
    sleepTimer > 0 && sleepRemainingSec > 0
      ? translate("{value1}分", { value1: Math.ceil(sleepRemainingSec / 60) })
      : sleepTimer === -1
      ? translate("本章")
      : translate("定时");

  const isLocalEngine = ttsSettings?.engine === 'local_zipvoice' && localTtsSupported;
  const customVoiceActive = isCustomLocalVoice(ttsSettings?.localVoice);
  const activeLocalEnVoice = ttsSettings?.localEnglishVoice ?? 'british-male';
  const normalizedActiveLang = (activeLanguage ?? narrationLanguage ?? '').trim().toLowerCase();
  const activeIsEnglish = normalizedActiveLang === 'en' || normalizedActiveLang.startsWith('en-');
  const localVoiceGroups = isLocalEngine
    ? [
        ...(activeIsEnglish
          ? [
              {
                label: translate("英文音色"),
                isEn: true,
                voices: LOCAL_EN_VOICES.map((v) => ({ id: v.id, name: localizeLabel(v.name) })),
              },
              {
                label: translate("中文音色"),
                isEn: false,
                voices: LOCAL_ZH_VOICES.map((v) => ({ id: v.id, name: localizeLabel(v.name) })),
              },
            ]
          : [
              {
                label: translate("中文音色"),
                isEn: false,
                voices: LOCAL_ZH_VOICES.map((v) => ({ id: v.id, name: localizeLabel(v.name) })),
              },
              {
                label: translate("英文音色"),
                isEn: true,
                voices: LOCAL_EN_VOICES.map((v) => ({ id: v.id, name: localizeLabel(v.name) })),
              },
            ]),
        ...(ttsSettings?.customLocalVoices?.length
          ? [{
              label: translate("我的人声"),
              isEn: false,
              isCustom: true,
              voices: ttsSettings.customLocalVoices.map((v) => ({ id: v.id, name: v.name })),
            }]
          : []),
      ]
    : [];
  const rawEdgeGroups = !isLocalEngine
    ? [
        { key: 'multi', label: translate("多语种通用"), voices: EDGE_NEURAL_VOICES.filter((v) => v.category === 'english') },
        { key: 'zh', label: translate("中文音色"), voices: EDGE_NEURAL_VOICES.filter((v) => v.category === 'featured') },
        { key: 'dialect', label: translate("方言音色"), voices: EDGE_NEURAL_VOICES.filter((v) => v.category === 'dialect') },
        { key: 'ja', label: translate("日语音色"), voices: EDGE_NEURAL_VOICES.filter((v) => v.category === 'japanese') },
        { key: 'ko', label: translate("韩语音色"), voices: EDGE_NEURAL_VOICES.filter((v) => v.category === 'korean') },
        { key: 'intl', label: translate("其他语种"), voices: EDGE_NEURAL_VOICES.filter((v) => v.category === 'international') },
      ].filter((g) => g.voices.length > 0)
    : [];
  const isOtherIntlLang = /^(fr|de|es)\b/.test(normalizedActiveLang);
  const edgeVoiceGroups =
    normalizedActiveLang.startsWith('ja')
      ? [...rawEdgeGroups.filter((g) => g.key === 'ja'), ...rawEdgeGroups.filter((g) => g.key !== 'ja')]
      : normalizedActiveLang.startsWith('ko')
        ? [...rawEdgeGroups.filter((g) => g.key === 'ko'), ...rawEdgeGroups.filter((g) => g.key !== 'ko')]
        : isOtherIntlLang
          ? [...rawEdgeGroups.filter((g) => g.key === 'intl'), ...rawEdgeGroups.filter((g) => g.key !== 'intl')]
          : rawEdgeGroups;

  return (
    <div
      ref={containerRef}
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-mini-player pointer-events-none relative z-30 ${desktopOnly ? 'hidden pointer-fine:md:flex' : 'flex'} justify-center ${
        inReaderToolbar
          ? 'w-full max-w-[430px] md:max-w-[520px] pointer-fine:md:max-w-[760px]'
          : 'px-3.5 sm:px-6'
      } ${
        inReader && !inReaderToolbar
          ? 'plip-safe-x shrink-0 bg-[var(--plip-paper)] pt-2 pb-[max(14px,var(--plip-safe-bottom))] sm:pb-[max(16px,var(--plip-safe-bottom))]'
          : ''
      }`}
    >
      <div className="pointer-events-auto relative w-full max-w-[760px]">
        {menuOpen && ttsSettings && (
          <div
            role="dialog"
            aria-label={translate("切换语音与音色")}
            className="absolute inset-x-0 bottom-[calc(100%+8px)] z-40 sm:left-auto sm:right-2 sm:w-[18.5rem] rounded-2xl border border-[var(--plip-border-strong)]/80 bg-[var(--plip-surface)]/96 p-3 shadow-[0_18px_46px_rgba(15,23,42,0.18)] backdrop-blur-2xl"
          >
            <div className="space-y-3">
              {onSwitchNarrationLanguage && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--plip-ink)]">{translate("朗读内容")}</span>
                  <div
                    role="group"
                    aria-label={translate("朗读内容")}
                    className="inline-flex h-7 items-center rounded-lg bg-[var(--plip-surface-muted)] p-0.5 text-xs"
                  >
                    <button
                      type="button"
                      aria-pressed={narrationLanguage == null}
                      onClick={() => onSwitchNarrationLanguage(null)}
                      className={`h-6 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                        narrationLanguage == null
                          ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-xs'
                          : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                      }`}
                    >
                      {translate("听原文")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={narrationLanguage != null}
                      onClick={() => onSwitchNarrationLanguage(targetLanguage)}
                      className={`h-6 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                        narrationLanguage != null
                          ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-xs'
                          : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                      }`}
                    >
                      {translate("听译文")}
                    </button>
                  </div>
                </div>
              )}

              {localTtsSupported && onSelectEngine && (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-[var(--plip-ink)]">{translate("朗读方式")}</span>
                  <div
                    role="group"
                    aria-label={translate("朗读方式")}
                    className="inline-flex h-7 items-center rounded-lg bg-[var(--plip-surface-muted)] p-0.5 text-xs"
                  >
                    <button
                      type="button"
                      aria-pressed={!isLocalEngine}
                      onClick={() => onSelectEngine('edge')}
                      className={`h-6 rounded-md px-2 text-xs font-medium transition-colors cursor-pointer ${
                        !isLocalEngine
                          ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-xs'
                          : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                      }`}
                    >
                      {translate("微软在线语音")}
                    </button>
                    <button
                      type="button"
                      aria-pressed={isLocalEngine}
                      onClick={() => onSelectEngine('local_zipvoice')}
                      className={`h-6 rounded-md px-2 text-xs font-medium transition-colors cursor-pointer ${
                        isLocalEngine
                          ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-xs'
                          : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                      } ${!localTtsReady ? 'opacity-65' : ''}`}
                    >
                      {translate("本地离线语音")}
                    </button>
                  </div>
                </div>
              )}

              <div className="border-t border-[var(--plip-border)]/70 pt-2">
                <div className="max-h-56 space-y-1.5 overflow-y-auto">
                  {isLocalEngine
                    ? localVoiceGroups.map((group) => (
                        <div key={group.label} className="space-y-0.5">
                          <div className="py-0.5 text-[11px] font-medium text-[var(--plip-ink-muted)]">{group.label}</div>
                          {group.voices.map((voice) => {
                            const active = group.isCustom
                              ? ttsSettings.localVoice === voice.id
                              : !customVoiceActive && (group.isEn ? activeLocalEnVoice === voice.id : ttsSettings.localVoice === voice.id);
                            return (
                              <button
                                key={voice.id}
                                type="button"
                                aria-pressed={active}
                                onClick={() => {
                                  onSelectLocalVoice?.(voice.id);
                                  setVoiceMenuOpen(false);
                                }}
                                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors ${
                                  active
                                    ? 'bg-[var(--plip-accent-soft)] font-semibold text-[var(--plip-accent)]'
                                    : 'text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)]'
                                }`}
                              >
                                <span className="min-w-0 truncate">{voice.name}</span>
                                {active && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
                              </button>
                            );
                          })}
                        </div>
                      ))
                    : edgeVoiceGroups.map((group) => (
                        <div key={group.label} className="space-y-0.5">
                          <div className="py-0.5 text-[11px] font-medium text-[var(--plip-ink-muted)]">{group.label}</div>
                          {group.voices.map((voice) => {
                            const active = ttsSettings.edgeVoice === voice.id;
                            return (
                              <button
                                key={voice.id}
                                type="button"
                                aria-pressed={active}
                                onClick={() => {
                                  onSelectEdgeVoice?.(voice.id);
                                  setVoiceMenuOpen(false);
                                }}
                                className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors ${
                                  active
                                    ? 'bg-[var(--plip-accent-soft)] font-semibold text-[var(--plip-accent)]'
                                    : 'text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)]'
                                }`}
                              >
                                <span className="min-w-0 truncate">{localizeLabel(voice.name)}</span>
                                {active && <Check className="size-3.5 shrink-0" aria-hidden="true" />}
                              </button>
                            );
                          })}
                        </div>
                      ))}
                </div>
              </div>
              {cloudConnected && (
                <OfflineAudiobookPackSection
                  book={book}
                  ttsSettings={ttsSettings}
                  narrationLanguage={narrationLanguage}
                  activeLanguage={activeLanguage}
                  voiceLabel={voiceName || ''}
                />
              )}
            </div>
          </div>
        )}

        <div data-motion-state={closing ? 'closing' : 'open'} className="plip-motion-popover relative w-full overflow-hidden rounded-2xl bg-[var(--plip-surface)]/88 shadow-[0_14px_38px_rgba(15,23,42,0.13),0_2px_8px_rgba(15,23,42,0.06),inset_0_1px_0_rgba(255,255,255,0.45)] backdrop-blur-md backdrop-saturate-150">
          <div className="flex items-center justify-between gap-2 px-3 py-2 sm:gap-3 sm:px-4 sm:py-2.5">
            <button
              onClick={onExpand}
              aria-label={inReader ? translate("定位《{title}》当前朗读位置", { title: book.title }) : translate("打开《{title}》阅读页", { title: book.title })}
              title={inReader ? translate("定位到当前朗读位置") : undefined}
              className="group flex min-h-10 min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left sm:min-h-0 sm:gap-3"
            >
              <div className="relative shrink-0">
                <BookCover book={book} size="sm" className="!w-7 !h-10 sm:!w-8 sm:!h-11" />
                {status === 'playing' && (
                  <span className="absolute -right-1 -bottom-1 flex h-4 w-4 items-center justify-center rounded-full bg-[var(--plip-accent)] text-white ring-2 ring-[var(--plip-surface)]">
                    <span className="flex items-end gap-[1.5px] h-2.5">
                      <span className="plip-eq-bar !w-[2px] !h-[7px]" />
                      <span className="plip-eq-bar !w-[2px] !h-[10px]" />
                      <span className="plip-eq-bar !w-[2px] !h-[6px]" />
                    </span>
                  </span>
                )}
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-xs font-bold group-hover:text-[var(--plip-accent)]">
                    {inReader ? translate("听书") : book.title}
                  </span>
                  {!inReader && (
                    <span className="hidden sm:inline shrink-0 text-[11px] text-[var(--plip-ink-muted)] truncate max-w-[150px]">
                      · {chapterTitle}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 truncate text-[11px] text-[var(--plip-ink-soft)]">
                  {currentSentence?.text || (inReader ? chapterTitle : translate("点击进入阅读页定位当前朗读"))}
                </p>
              </div>
            </button>

            <div className="flex shrink-0 items-center gap-0.5 sm:gap-1.5">
              {voiceName && canSwitchVoice && (
                <button
                  type="button"
                  aria-expanded={menuOpen}
                  aria-label={translate("切换语音与音色")}
                  title={translate("切换语音与音色")}
                  onClick={() => setVoiceMenuOpen((open) => !open)}
                  className={`hidden sm:inline-flex max-w-[148px] items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                    menuOpen
                      ? 'bg-[var(--plip-accent)] text-white'
                      : 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]/80'
                  }`}
                >
                  <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
                  <span className="truncate">{voiceName}</span>
                  <ChevronDown className={`h-2.5 w-2.5 shrink-0 transition-transform ${menuOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
                </button>
              )}

              {onCycleRate && (
                <button
                  onClick={onCycleRate}
                  title={translate("点击切换听书倍速")}
                  aria-label={translate("切换听书倍速")}
                  className="hidden sm:inline-flex items-center rounded-full bg-[var(--plip-paper)] px-2.5 py-1 text-[11px] font-semibold tabular-nums text-[var(--plip-ink-soft)] hover:text-[var(--plip-accent)] cursor-pointer"
                >
                  {rate.toFixed(rate % 1 === 0 ? 1 : 2)}x
                </button>
              )}

              {onCycleSleep && (
                <button
                  onClick={onCycleSleep}
                  title={translate("点击切换睡前定时")}
                  aria-label={translate("切换睡前定时")}
                  className={`hidden md:inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium cursor-pointer ${
                    sleepTimer !== 0
                      ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                      : 'bg-[var(--plip-paper)] text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)]'
                  }`}
                >
                  <Clock className="h-3 w-3" />
                  <span>{sleepBadge}</span>
                </button>
              )}

              {onSkipSeconds && (
                <button
                  onClick={() => onSkipSeconds(-15)}
                  title={translate("快退 15 秒")}
                  aria-label={translate("快退 15 秒")}
                  className="flex size-9 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:size-8"
                >
                  <Rewind15 className="size-[19px] sm:size-5" />
                </button>
              )}

              <button
                onClick={onTogglePlay}
                title={status === 'playing' || status === 'loading' ? translate("暂停") : translate("继续听书")}
                aria-label={status === 'playing' || status === 'loading' ? translate("暂停听书") : translate("继续听书")}
                className="group flex size-9 cursor-pointer items-center justify-center rounded-full sm:size-9"
              >
                <span className="grid size-8 place-items-center rounded-full bg-[var(--plip-accent)] text-white shadow-xs transition-colors group-hover:bg-[var(--plip-accent-hover)] sm:size-8.5">
                  <span key={status} className="plip-motion-state-icon grid place-items-center" aria-hidden="true">
                    {status === 'loading' ? (
                      <Loader2 className="size-4 motion-safe:animate-spin" />
                    ) : status === 'playing' ? (
                      <Pause className="size-4" />
                    ) : (
                      <Play className="size-[15px]" />
                    )}
                  </span>
                </span>
              </button>

              {onSkipSeconds && (
                <button
                  onClick={() => onSkipSeconds(15)}
                  title={translate("快进 15 秒")}
                  aria-label={translate("快进 15 秒")}
                  className="flex size-9 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:size-8"
                >
                  <Forward15 className="size-[19px] sm:size-5" />
                </button>
              )}

              <button
                onClick={onStop}
                title={translate("退出听书")}
                aria-label={translate("退出听书")}
                className="flex size-8 cursor-pointer items-center justify-center rounded-full text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] sm:size-7 plip-close-button"
              >
                <X className="size-3.5" />
              </button>
            </div>
          </div>

          {/* Mobile secondary control strip: full-width voice/engine pill + rate & sleep timer */}
          {((voiceName && canSwitchVoice) || onCycleRate || onCycleSleep) && (
            <div className="flex items-center justify-between gap-2 border-t border-[var(--plip-border)]/50 px-3 py-1.5 sm:hidden">
              <div className="min-w-0 flex-1">
                {voiceName && canSwitchVoice && (
                  <button
                    type="button"
                    aria-expanded={menuOpen}
                    aria-label={translate("切换语音与音色")}
                    onClick={() => setVoiceMenuOpen((open) => !open)}
                    className={`inline-flex max-w-full items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-semibold transition-colors cursor-pointer ${
                      menuOpen
                        ? 'bg-[var(--plip-accent)] text-white'
                        : 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] active:bg-[var(--plip-accent-soft)]/80'
                    }`}
                  >
                    <Sparkles className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{voiceName}</span>
                    <ChevronDown className={`h-2.5 w-2.5 shrink-0 transition-transform ${menuOpen ? 'rotate-180' : ''}`} aria-hidden="true" />
                  </button>
                )}
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {onCycleRate && (
                  <button
                    type="button"
                    onClick={onCycleRate}
                    aria-label={translate("切换听书倍速")}
                    className="inline-flex items-center rounded-full bg-[var(--plip-paper)] px-2.5 py-1 text-[11px] font-semibold tabular-nums text-[var(--plip-ink-soft)] active:text-[var(--plip-accent)] cursor-pointer"
                  >
                    {rate.toFixed(rate % 1 === 0 ? 1 : 2)}x
                  </button>
                )}
                {onCycleSleep && (
                  <button
                    type="button"
                    onClick={onCycleSleep}
                    aria-label={translate("切换睡前定时")}
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium cursor-pointer ${
                      sleepTimer !== 0
                        ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                        : 'bg-[var(--plip-paper)] text-[var(--plip-ink-soft)] active:bg-[var(--plip-surface-hover)]'
                    }`}
                  >
                    <Clock className="h-3 w-3" aria-hidden="true" />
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
