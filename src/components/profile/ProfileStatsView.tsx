import type { MacUpdate } from '../../hooks/useMacUpdate';
import { MacSoftwareUpdate } from './MacSoftwareUpdate';
import { AppleAccountSettings } from './AppleAccountSettings';
import type { useAppleAccount } from '../../hooks/useAppleAccount';
import type { useCloudLibrarySync } from '../../hooks/useCloudLibrarySync';
import { AgentSettingsFields, ExternalAiSettings } from './AgentSettingsFields';
import { KnowledgeBaseSettings } from './KnowledgeBaseSettings';
import { SettingsModule } from './SettingsModule';
import type { SettingsChange } from '../../hooks/usePersistedSettings';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import { formatDate, languageOptions, localizeLabel, setLanguagePreference, useLanguagePreference, useLocale, type LanguagePreference, translate } from '../../lib/i18n';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  BookOpen,
  Calendar,
  Check,
  ChevronDown,
  Clock,
  ExternalLink,
  FileText,
  Flame,
  Headphones,
  MessageSquare,
  Mic2,
  Plus,
  Sliders,
  Trash2,
  Type,
  Upload,
  Volume2,
  X,
} from '../icons/IconfontIcons';
import type {
  AiSettings,
  Annotation,
  BookMeta,
  CustomLocalVoice,
  DailyReadingStats,
  EdgeTtsStatus,
  LocalMtProgress,
  LocalMtStatus,
  LocalTtsProgress,
  LocalTtsStatus,
  TtsSettings,
} from '../../types/book';
import { EDGE_NEURAL_VOICES } from '../../lib/audio/edgeVoices';
import { LOCAL_ZIPVOICE_VOICES } from '../../lib/audio/localVoices';
import { startMicWavRecording, type ActiveMicRecording } from '../../lib/audio/micRecorder';
import {
  deleteLocalVoicePrompt,
  getLocalMtStatus,
  installLocalMt,
  isTauriApp,
  pickAndImportLocalVoicePrompt,
  saveRecordedLocalVoicePrompt,
  subscribeLocalMtProgress,
} from '../../lib/native/tauriBridge';
import { isIosDevice } from '../../lib/iosKeyboard';
import { formatDuration, getLocalDateKey } from '../../lib/utils';
import { SelectMenu } from '../common/SelectMenu';
import type { BookConversionSupport } from '../../lib/native/bookConversion';
import { normalizeTranslationEngine, translationLanguages, type DefaultTranslationPreferences, type TranslationLanguage } from '../../lib/ai/bookTranslation';
import { getDefaultTranslationPreferences, saveDefaultTranslationPreferences } from '../../lib/storage/db';

interface ProfileStatsViewProps {
  macUpdate: MacUpdate;
  appleAccount: ReturnType<typeof useAppleAccount>;
  cloudSync: ReturnType<typeof useCloudLibrarySync>;
  section: 'stats' | 'settings';
  requestedAiPanel?: 'chat' | 'knowledge';
  onSectionChange: (section: 'stats' | 'settings') => void;
  books: BookMeta[];
  annotations: Annotation[];
  dailyStats: DailyReadingStats[];
  ttsSettings: TtsSettings;
  aiSettings: AiSettings;
  edgeStatus: EdgeTtsStatus;
  localTtsStatus: LocalTtsStatus;
  localTtsProgress: LocalTtsProgress | null;
  onUpdateTtsSettings: (patch: Partial<TtsSettings>) => void;
  onUpdateAiSettings: (change: SettingsChange<AiSettings>) => void;
  onPreviewEdgeVoice: (voiceId: string, lang: 'zh' | 'en') => void;
  onInstallLocalTts: () => Promise<void>;
  onImportLocalVoicePrompt: () => Promise<void>;
  onPreviewLocalVoice: (voiceId: string, lang?: 'zh' | 'en') => void;
  importSupport?: BookConversionSupport;
  onImportCloudBook: (file: File) => Promise<void>;
}


function heatColor(level: number) {
  return `color-mix(in srgb, var(--plip-accent) ${level * 25}%, var(--plip-stat-empty))`;
}

export const ProfileStatsView = memo(function ProfileStatsView({
  macUpdate,
  appleAccount,
  cloudSync,
  section: requestedSection,
  requestedAiPanel,
  onSectionChange,
  books,
  annotations,
  dailyStats,
  ttsSettings,
  aiSettings,
  edgeStatus,
  localTtsStatus,
  localTtsProgress,
  onUpdateTtsSettings,
  onUpdateAiSettings,
  onPreviewEdgeVoice,
  onInstallLocalTts,
  onImportLocalVoicePrompt,
  onPreviewLocalVoice,
}: ProfileStatsViewProps) {
  const signedIn = Boolean(appleAccount.status.readingStatsKey);
  const section = signedIn ? requestedSection : 'settings';
  const locale = useLocale();
  const languagePreference = useLanguagePreference();
  const [translationPrefs, setTranslationPrefs] = useState<DefaultTranslationPreferences>({
    language: 'auto',
    autoShow: false,
    engine: 'llm',
  });
  const [translationPrefsReady, setTranslationPrefsReady] = useState(false);
  const [localMtStatus, setLocalMtStatus] = useState<LocalMtStatus>({
    supported: false,
    ready: false,
    installing: false,
    runtimeReady: false,
    modelReady: false,
    modelName: 'Hy-MT3-1.8B',
    message: '',
  });
  const [localMtProgress, setLocalMtProgress] = useState<LocalMtProgress | null>(null);
  const [localMtError, setLocalMtError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    void getDefaultTranslationPreferences()
      .then((saved) => {
        if (!active || !saved) return;
        setTranslationPrefs({
          language: saved.language === 'auto' || Object.hasOwn(translationLanguages, saved.language) ? saved.language : 'auto',
          autoShow: Boolean(saved.autoShow),
          engine: normalizeTranslationEngine(saved.engine),
        });
      })
      .catch(() => {})
      .finally(() => {
        if (active) setTranslationPrefsReady(true);
      });
    const refreshLocalMt = () => {
      void getLocalMtStatus()
        .then((status) => {
          if (active) setLocalMtStatus(status);
        })
        .catch(() => {});
    };
    refreshLocalMt();
    let unlistenMt: (() => void) | undefined;
    void subscribeLocalMtProgress((progress) => {
      if (!active) return;
      setLocalMtProgress(progress);
      if (progress.stage === 'done') refreshLocalMt();
    }).then((fn) => {
      if (active) unlistenMt = fn;
      else fn();
    });
    window.addEventListener('plip:local-mt-status-changed', refreshLocalMt);
    return () => {
      active = false;
      unlistenMt?.();
      window.removeEventListener('plip:local-mt-status-changed', refreshLocalMt);
    };
  }, []);
  const handleInstallLocalMt = async () => {
    setLocalMtError(null);
    setLocalMtStatus((prev) => ({ ...prev, installing: true }));
    setLocalMtProgress({ stage: 'prepare', progress: 0.02, message: '正在准备下载混元 Hy-MT3-1.8B…' });
    try {
      const next = await installLocalMt();
      setLocalMtStatus(next);
      setLocalMtProgress(null);
      window.dispatchEvent(new Event('plip:local-mt-status-changed'));
    } catch (error) {
      setLocalMtError(error instanceof Error ? error.message : String(error));
      setLocalMtProgress(null);
      const status = await getLocalMtStatus().catch(() => null);
      if (status) setLocalMtStatus(status);
      else setLocalMtStatus((prev) => ({ ...prev, installing: false }));
    }
  };
  const translationTargetOptions = useMemo(
    () => [
      { value: 'auto' as const, label: translate("跟随界面语言") },
      ...(Object.keys(translationLanguages) as TranslationLanguage[]).map((value) => ({
        value,
        label: translationLanguages[value],
        lang: value,
      })),
    ],
    [locale],
  );
  const updateTranslationPrefs = (patch: Partial<DefaultTranslationPreferences>) => {
    setTranslationPrefs((current) => {
      const next = { ...current, ...patch };
      void saveDefaultTranslationPreferences(next).catch(() => {});
      return next;
    });
  };
  const [showAllVoices, setShowAllVoices] = useState(false);
  const [showAllLocalVoices, setShowAllLocalVoices] = useState(false);
  const customLocalVoices = ttsSettings.customLocalVoices ?? [];
  const [cloneOpen, setCloneOpen] = useState(false);
  const [cloneDraftId, setCloneDraftId] = useState<string>('');
  const [cloneName, setCloneName] = useState('');
  const [clonePromptText, setClonePromptText] = useState('');
  const [cloneFileName, setCloneFileName] = useState('');
  const [cloneAudioReady, setCloneAudioReady] = useState(false);
  const [cloneBusy, setCloneBusy] = useState(false);
  const [cloneError, setCloneError] = useState<string | null>(null);
  const [micRecording, setMicRecording] = useState(false);
  const [micElapsedSec, setMicElapsedSec] = useState(0);
  const activeRecordingRef = useRef<ActiveMicRecording | null>(null);

  const DEFAULT_RECORD_SCRIPT = '真正的阅读是一场跨越时间与空间的深度对话，窗外微风拂过，书页轻轻翻动。';

  useEffect(() => {
    return () => {
      activeRecordingRef.current?.cancel();
      activeRecordingRef.current = null;
    };
  }, []);

  const openCloneComposer = () => {
    const nextId = `custom_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setCloneDraftId(nextId);
    setCloneName('');
    setClonePromptText(DEFAULT_RECORD_SCRIPT);
    setCloneFileName('');
    setCloneAudioReady(false);
    setCloneError(null);
    setMicRecording(false);
    setMicElapsedSec(0);
    setCloneOpen(true);
  };

  const closeCloneComposer = () => {
    activeRecordingRef.current?.cancel();
    activeRecordingRef.current = null;
    setMicRecording(false);
    if (cloneAudioReady && cloneDraftId) {
      void deleteLocalVoicePrompt(cloneDraftId).catch(() => {});
    }
    setCloneOpen(false);
    setCloneError(null);
  };

  const handleImportCloneFile = async () => {
    if (!cloneDraftId) return;
    setCloneError(null);
    setCloneBusy(true);
    try {
      const fileName = await pickAndImportLocalVoicePrompt(cloneDraftId);
      if (fileName) {
        setCloneFileName(fileName);
        setCloneAudioReady(true);
        if (!cloneName.trim()) {
          setCloneName(fileName.replace(/\.[^.]+$/, '').slice(0, 18));
        }
        if (clonePromptText === DEFAULT_RECORD_SCRIPT) {
          setClonePromptText('');
        }
      }
    } catch (error) {
      setCloneError(localizeNativeError(error));
    } finally {
      setCloneBusy(false);
    }
  };

  const handleStopMicRecord = async () => {
    const rec = activeRecordingRef.current;
    if (!rec || !cloneDraftId) return;
    activeRecordingRef.current = null;
    setMicRecording(false);
    setCloneBusy(true);
    setCloneError(null);
    try {
      const { wavBase64, durationSec } = await rec.stop();
      if (durationSec < 2.0) {
        setCloneError(translate("录音时间过短，请至少录制 2 秒清晰人声"));
        return;
      }
      const savedName = await saveRecordedLocalVoicePrompt(cloneDraftId, wavBase64);
      setCloneFileName(savedName);
      setCloneAudioReady(true);
      if (!clonePromptText.trim()) setClonePromptText(DEFAULT_RECORD_SCRIPT);
    } catch (error) {
      setCloneError(localizeNativeError(error));
    } finally {
      setCloneBusy(false);
    }
  };

  const handleToggleMicRecord = async () => {
    if (micRecording) {
      await handleStopMicRecord();
      return;
    }
    setCloneError(null);
    if (!clonePromptText.trim()) setClonePromptText(DEFAULT_RECORD_SCRIPT);
    try {
      setMicElapsedSec(0);
      const rec = await startMicWavRecording((sec) => {
        setMicElapsedSec(sec);
        if (sec >= 10.0) {
          void handleStopMicRecord();
        }
      });
      activeRecordingRef.current = rec;
      setMicRecording(true);
    } catch (error) {
      setCloneError(localizeNativeError(error));
    }
  };

  const handleSaveCustomVoice = () => {
    const trimmedName = cloneName.trim();
    const trimmedText = clonePromptText.trim();
    if (!trimmedName) {
      setCloneError(translate("请先填写音色名称"));
      return;
    }
    if (!cloneAudioReady || !cloneDraftId) {
      setCloneError(translate("请先录制或导入 3～10 秒参考音频"));
      return;
    }
    if (!trimmedText) {
      setCloneError(translate("请填写与参考音频一致的文字内容"));
      return;
    }
    const created: CustomLocalVoice = {
      id: cloneDraftId,
      name: trimmedName,
      promptText: trimmedText,
      fileName: cloneFileName || 'custom.wav',
      createdAt: Date.now(),
    };
    const nextList = [...customLocalVoices, created];
    onUpdateTtsSettings({
      customLocalVoices: nextList,
      localVoice: created.id,
    });
    setCloneAudioReady(false);
    setCloneOpen(false);
    setCloneError(null);
    // Defer preview slightly so ttsSettings ref reflects the newly saved custom voice.
    window.setTimeout(() => onPreviewLocalVoice(created.id, 'zh'), 60);
  };

  const handleDeleteCustomVoice = (voiceId: string) => {
    void deleteLocalVoicePrompt(voiceId).catch(() => {});
    const nextList = customLocalVoices.filter((voice) => voice.id !== voiceId);
    const patch: Partial<TtsSettings> = { customLocalVoices: nextList };
    if (ttsSettings.localVoice === voiceId) {
      patch.localVoice = 'news-female-2';
    }
    onUpdateTtsSettings(patch);
  };

  const visibleVoices = showAllVoices ? EDGE_NEURAL_VOICES : EDGE_NEURAL_VOICES.filter(
    (voice, index) => index < 4 || voice.id === ttsSettings.edgeVoice,
  );
  const visibleLocalVoices = showAllLocalVoices ? LOCAL_ZIPVOICE_VOICES : LOCAL_ZIPVOICE_VOICES.filter(
    (voice, index) => index < 4 || voice.id === ttsSettings.localVoice,
  );

  const native = isTauriApp();
  const retainStats = native && isIosDevice() && signedIn && section === 'settings';
  const chatModuleRef = useRef<HTMLElement>(null);
  const knowledgeModuleRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!requestedAiPanel || section !== 'settings') return;
    const module = (requestedAiPanel === 'chat' ? chatModuleRef : knowledgeModuleRef).current;
    module?.scrollIntoView({ block: 'start' });
    module?.focus({ preventScroll: true });
  }, [requestedAiPanel, section]);

  const statsMap = useMemo(() => new Map(dailyStats.map((d) => [d.date, d.seconds])), [dailyStats]);
  const todaySeconds = statsMap.get(getLocalDateKey()) ?? 0;

  const totalReadingSeconds = useMemo(
    () => dailyStats.reduce((sum, day) => sum + day.seconds, 0),
    [dailyStats]
  );
  const finishedCount = useMemo(
    () => books.filter((b) => b.finished || b.progress.percent >= 99).length,
    [books]
  );

  // Streak days (local timezone calendar dates)
  const streakDays = useMemo(() => {
    let streak = 0;
    const d = new Date();
    for (let i = 0; i < 365; i++) {
      const k = getLocalDateKey(d);
      if ((statsMap.get(k) ?? 0) >= 60) streak++;
      else if (i > 0) break;
      d.setDate(d.getDate() - 1);
    }
    return streak;
  }, [statsMap]);

  // Last 7 days bar chart
  const last7Days = useMemo(() => {
    const arr: Array<{ date: string; label: string; minutes: number }> = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = getLocalDateKey(d);
      arr.push({
        date: key,
        label: i === 0 ? translate("今") : formatDate(d, { weekday: locale === "en" ? "short" : "narrow" }),
        minutes: Math.floor((statsMap.get(key) ?? 0) / 60),
      });
    }
    return arr;
  }, [locale, statsMap]);

  const maxWeekMin = Math.max(...last7Days.map((d) => d.minutes), 10);

  // 16-week (112 days) calendar heatmap
  const heatmapDays = useMemo(() => {
    const arr: Array<{ date: string; minutes: number; level: number }> = [];
    for (let i = 111; i >= 0; i--) {
      const d = new Date();
      d.setDate(d.getDate() - i);
      const key = getLocalDateKey(d);
      const mins = Math.floor((statsMap.get(key) ?? 0) / 60);
      const level = mins === 0 ? 0 : mins < 10 ? 1 : mins < 30 ? 2 : mins < 60 ? 3 : 4;
      arr.push({ date: key, minutes: mins, level });
    }
    return arr;
  }, [statsMap]);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]">
      <div className={`plip-page-gutter shrink-0 pt-0.5 pb-2 page-desktop:pt-3 page-desktop:pb-2.5 ${section === 'settings' ? 'plip-settings-stage' : ''}`}>
        <div className="flex min-h-7 items-center gap-3">
          <h1 className="text-[18.5px] leading-7 font-bold tracking-tight text-[var(--plip-ink)]">
            {translate("我的")}
          </h1>
          {signedIn && (
            <div role="group" aria-label={translate("我的")} className="ms-auto flex items-center rounded-full bg-[var(--plip-surface-muted)] p-0.5 text-xs">
              <button
                type="button"
                aria-pressed={section === 'stats'}
                onClick={() => onSectionChange('stats')}
                className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 font-semibold transition cursor-pointer @[520px]/page:px-3 @[520px]/page:py-1.5 ${
                  section === 'stats'
                    ? 'bg-[var(--plip-surface)] text-[var(--plip-accent)] shadow-xs'
                    : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                }`}
              >
                <BarChart3 className="size-3 page-desktop:size-3.5" aria-hidden="true" />
                <span>{translate("阅读统计")}</span>
              </button>
              <button
                type="button"
                aria-pressed={section === 'settings'}
                onClick={() => onSectionChange('settings')}
                className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 font-semibold transition cursor-pointer @[520px]/page:px-3 @[520px]/page:py-1.5 ${
                  section === 'settings'
                    ? 'bg-[var(--plip-surface)] text-[var(--plip-accent)] shadow-xs'
                    : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                }`}
              >
                <Sliders className="size-3 page-desktop:size-3.5" aria-hidden="true" />
                <span>{translate("设置")}</span>
              </button>
            </div>
          )}
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {(section === 'stats' || retainStats) && (
          <div
            key="stats"
            data-ios-back-reveal={retainStats ? '' : undefined}
            inert={retainStats}
            className={`plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-2.5 @[820px]/page:pt-4 ${retainStats ? 'plip-ios-back-retained absolute inset-0' : ''}`}
          >
            <div className="plip-stats grid w-full gap-3 @[720px]/page:gap-4">
              <div className="grid grid-cols-2 gap-3 @[720px]/page:grid-cols-3 @[720px]/page:gap-4">
                <section className="plip-stat-card">
                  <h2 className="plip-stat-label">
                    <Clock aria-hidden="true" />
                    {translate("今日阅读时长")}
                  </h2>
                  <p className="plip-stat-value">
                    {todaySeconds > 0 ? formatDuration(todaySeconds) : translate("{minutes} 分钟", { minutes: 0 })}
                  </p>
                </section>

                <section className="plip-stat-card">
                  <h2 className="plip-stat-label">
                    <Flame aria-hidden="true" />
                    {translate("连续阅读打卡")}
                  </h2>
                  <p className="plip-stat-value">{translate("连续 {days} 天", { days: streakDays })}</p>
                  <p className="plip-stat-caption">
                    {translate("累计时长：{duration}", { duration: totalReadingSeconds > 0 ? formatDuration(totalReadingSeconds) : translate("{minutes} 分钟", { minutes: 0 }) })}
                  </p>
                </section>

                <section className="plip-stat-card col-span-full @[720px]/page:col-span-1">
                  <h2 className="plip-stat-label">
                    <BookOpen aria-hidden="true" />
                    {translate("藏书与沉淀")}
                  </h2>
                  <dl className="mt-3 grid grid-cols-3 gap-2">
                    {[
                      { label: translate("书架藏书"), count: books.length },
                      { label: translate("已读完"), count: finishedCount },
                      { label: translate("划线想法"), count: annotations.length },
                    ].map(({ label, count }) => (
                      <div key={label} className="flex min-w-0 flex-col gap-1">
                        <dt className="plip-stat-caption">{label}</dt>
                        <dd className="order-first text-2xl leading-tight font-semibold tabular-nums">{count}</dd>
                      </div>
                    ))}
                  </dl>
                  <p className="plip-stat-caption mt-3">
                    {translate("统计截至 {date}", { date: formatDate(Date.now(), { dateStyle: "medium" }) })}
                  </p>
                </section>
              </div>

              <div className="grid gap-3 @[820px]/page:grid-cols-2 @[820px]/page:gap-4">
                <section className="plip-stat-card">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <h2 className="plip-stat-heading">
                      <BarChart3 />
                      {translate("近 7 天阅读 / 听书趋势")}
                    </h2>
                    <span className="plip-stat-caption">
                      {translate("近一周合计 {minutes} 分钟", { minutes: last7Days.reduce((sum, day) => sum + day.minutes, 0) })}
                    </span>
                  </div>
                  <ul className="mt-auto grid grid-cols-7 gap-1 pt-7">
                    {last7Days.map(day => {
                      const description = translate("{date}：阅读/听书 {minutes} 分钟", { date: day.date, minutes: day.minutes });
                      return (
                        <li key={day.date} title={description} className="min-w-0 text-center">
                          <span className="sr-only">{description}</span>
                          <div aria-hidden="true" className="mx-auto flex h-24 w-3/5 max-w-7 items-end">
                            <div
                              className="relative w-full rounded-t-md"
                              style={{
                                height: day.minutes ? `${(day.minutes / maxWeekMin) * 100}%` : 2,
                                minHeight: 2,
                                background: day.minutes ? 'var(--plip-accent)' : 'var(--plip-stat-empty)',
                              }}
                            >
                              {day.minutes > 0 && <span className="plip-stat-caption absolute inset-x-0 bottom-full mb-1">{day.minutes}</span>}
                            </div>
                          </div>
                          <span aria-hidden="true" className="plip-stat-caption mt-2 block">{day.label}</span>
                        </li>
                      );
                    })}
                  </ul>
                </section>

                <section className="plip-stat-card">
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <h2 className="plip-stat-heading">
                      <Calendar />
                      {translate("阅读日历热力图（近 16 周）")}
                    </h2>
                    <div className="plip-stat-caption flex items-center gap-1">
                      <span>{translate("少")}</span>
                      {[0, 1, 2, 3, 4].map(level => (
                        <span key={level} aria-hidden="true" className="size-2 rounded-[2px]" style={{ backgroundColor: heatColor(level) }} />
                      ))}
                      <span>{translate("多")}</span>
                    </div>
                  </div>
                  <div className="mx-auto mt-5 w-full max-w-96">
                    <div className="grid grid-flow-col grid-cols-16 grid-rows-7 gap-[clamp(2px,0.4vw,5px)]">
                      {heatmapDays.map(day => (
                        <div
                          key={day.date}
                          title={translate("{date}：阅读/听书 {minutes} 分钟", { date: day.date, minutes: day.minutes })}
                          className="aspect-square min-w-0 rounded-[3px]"
                          style={{ backgroundColor: heatColor(day.level) }}
                        />
                      ))}
                    </div>
                    <div className="plip-stat-caption mt-2 flex justify-between">
                      {[heatmapDays[0], heatmapDays[heatmapDays.length - 1]].map(day => (
                        <time key={day.date} dateTime={day.date}>
                          {formatDate(new Date(day.date + 'T12:00:00'), { month: 'short', day: 'numeric' })}
                        </time>
                      ))}
                    </div>
                  </div>
                </section>
              </div>
            </div>
          </div>
        )}
        {section === 'settings' && (
          <div
            key="settings"
            data-ios-back-screen={retainStats ? '' : undefined}
            data-keyboard-scroll=""
            className={`${retainStats ? 'plip-motion-screen relative z-10' : 'plip-motion-page'} plip-page-gutter plip-content-scroll plip-settings-stage min-h-0 flex-1 overflow-y-auto overscroll-contain`}
          >
            <div className="plip-profile-settings">
              <AppleAccountSettings account={appleAccount} cloudSync={cloudSync} />
              <section aria-labelledby="profile-language-label">
                <div className="plip-settings-card">
                  <div className="plip-settings-row">
                    <Type className="plip-settings-row-icon" aria-hidden="true" />
                    <span id="profile-language-label" className="plip-settings-row-label">{translate("界面语言")}</span>
                    <SelectMenu<LanguagePreference>
                      id="interface-language"
                      label={translate("界面语言")}
                      chevronDirection="right"
                      value={languagePreference}
                      onChange={setLanguagePreference}
                      options={[{ value: 'system', label: translate("跟随系统") }, ...languageOptions]}
                      className="plip-settings-language"
                    />
                  </div>
                </div>
              </section>

              <SettingsModule icon={MessageSquare} label={translate("对话模型")} titleId="profile-chat-title"
                ref={chatModuleRef} className="scroll-mt-3 outline-none">
                <AgentSettingsFields settings={aiSettings} onChange={onUpdateAiSettings} />
              </SettingsModule>

              <SettingsModule icon={FileText} label={translate("阅读翻译")} titleId="profile-translation-title">
                <div className="space-y-1">
                  <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <span className="text-xs font-medium text-[var(--plip-ink-soft)]">{translate("翻译引擎")}</span>
                    <div role="group" aria-label={translate("翻译引擎")} className="plip-chat-config plip-chat-connection-modes ml-auto">
                      <button
                        type="button"
                        disabled={!translationPrefsReady}
                        aria-pressed={(translationPrefs.engine ?? 'llm') === 'llm'}
                        onClick={() => updateTranslationPrefs({ engine: 'llm' })}
                      >
                        {translate("AI 大模型")}
                      </button>
                      {localMtStatus.supported && (
                        <button
                          type="button"
                          disabled={!translationPrefsReady}
                          aria-pressed={translationPrefs.engine === 'hy_mt'}
                          onClick={() => updateTranslationPrefs({ engine: 'hy_mt' })}
                        >
                          {translate("混元本地")}
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={!translationPrefsReady}
                        aria-pressed={translationPrefs.engine === 'local'}
                        onClick={() => updateTranslationPrefs({ engine: 'local' })}
                      >
                        {translate("本地离线")}
                      </button>
                    </div>
                  </div>
                  <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-3 gap-y-1">
                    <span className="text-xs font-medium text-[var(--plip-ink-soft)]">{translate("默认目标语言")}</span>
                    <SelectMenu<'auto' | TranslationLanguage>
                      id="default-translation-language"
                      label={translate("默认目标语言")}
                      chevronDirection="right"
                      disabled={!translationPrefsReady}
                      value={translationPrefs.language}
                      onChange={(language) => updateTranslationPrefs({ language })}
                      options={translationTargetOptions}
                      className="plip-settings-language ml-auto -mr-2 max-w-[60%] !px-2 !min-h-8 text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
                    />
                  </div>
                  <label className="flex min-h-9 cursor-pointer items-center justify-between gap-3">
                    <span className="text-xs font-medium text-[var(--plip-ink-soft)]">{translate("默认开启边读边译")}</span>
                    <input
                      type="checkbox"
                      role="switch"
                      disabled={!translationPrefsReady}
                      checked={translationPrefs.autoShow}
                      onChange={(event) => updateTranslationPrefs({ autoShow: event.target.checked })}
                      className="plip-setting-switch shrink-0 disabled:opacity-50"
                    />
                  </label>
                  {translationPrefs.engine === 'hy_mt' && localMtStatus.supported && !localMtStatus.ready && (
                    <div className="mt-2 space-y-2.5 rounded-xl bg-[var(--plip-surface-muted)]/60 p-3 text-xs">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="space-y-0.5">
                          <p className="font-medium text-[var(--plip-ink)]">
                            {translate("腾讯混元 Hy-MT3-1.8B")}
                          </p>
                          <p className="text-[11px] text-[var(--plip-ink-soft)]">
                            {localMtProgress?.message || translate("无需联网即可使用腾讯混元 Hy-MT3-1.8B 翻译书籍，支持 102 种语言，需下载约 1.26 GB 模型包。")}
                          </p>
                        </div>
                        <button
                          type="button"
                          disabled={localMtStatus.installing}
                          onClick={() => void handleInstallLocalMt()}
                          className="h-7 shrink-0 rounded-lg bg-[var(--plip-accent)] px-2.5 text-xs font-medium text-white disabled:opacity-55 cursor-pointer"
                        >
                          {localMtStatus.installing ? translate("正在下载…") : translate("下载混元翻译模型")}
                        </button>
                      </div>
                      {localMtProgress && (
                        <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
                          <div
                            className="h-full rounded-full bg-[var(--plip-accent)] transition-all duration-300"
                            style={{ width: `${Math.max(4, Math.round(localMtProgress.progress * 100))}%` }}
                          />
                        </div>
                      )}
                      {localMtError && (
                        <p role="alert" className="text-[11px] text-red-600 dark:text-red-400">{localMtError}</p>
                      )}
                    </div>
                  )}
                  <p className="pt-1 text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                    {(translationPrefs.engine ?? 'llm') === 'llm'
                      ? translate("默认使用上方已配置的对话大模型进行书籍翻译，单本书可在阅读页单独调整。")
                      : translationPrefs.engine === 'hy_mt'
                        ? translate("腾讯混元 Hy-MT3-1.8B 本地模型（约 1.26 GB），本机 Metal GPU 完全离线运行，单本书可在阅读页单独调整。")
                        : translate("阅读时在本机翻译可见段落，单本书可在阅读页单独调整。首次使用语言组合时需下载语言包。")}
                  </p>
                </div>
              </SettingsModule>

              <SettingsModule icon={Headphones} label={translate("语音朗读")} titleId="profile-voice-title">
                <div className="space-y-3">
                  {localTtsStatus.supported && (
                    <div className="inline-flex h-7 items-center rounded-lg bg-[var(--plip-surface-muted)] p-0.5 text-xs">
                      <button
                        type="button"
                        aria-pressed={ttsSettings.engine !== 'local_zipvoice'}
                        onClick={() => onUpdateTtsSettings({ engine: 'edge' })}
                        className={`h-6 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                          ttsSettings.engine !== 'local_zipvoice'
                            ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-xs'
                            : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                        }`}
                      >
                        {translate("微软在线语音")}
                      </button>
                      <button
                        type="button"
                        aria-pressed={ttsSettings.engine === 'local_zipvoice'}
                        onClick={() => onUpdateTtsSettings({ engine: 'local_zipvoice' })}
                        className={`h-6 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                          ttsSettings.engine === 'local_zipvoice'
                            ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-xs'
                            : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                        }`}
                      >
                        {translate("本地离线语音")}
                      </button>
                    </div>
                  )}

                  {ttsSettings.engine === 'local_zipvoice' && localTtsStatus.supported ? (
                    <div className="space-y-3">
                      {!localTtsStatus.ready ? (
                        <div className="space-y-2.5 rounded-xl bg-[var(--plip-surface-muted)]/60 p-3 text-xs">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="space-y-0.5">
                              <p className="font-medium text-[var(--plip-ink)]">
                                {translate("sherpa-onnx ZipVoice 本地离线语音")}
                              </p>
                              <p className="text-[11px] text-[var(--plip-ink-soft)]">
                                {localTtsProgress?.message || localTtsStatus.message || translate("无需联网即可中英朗读与声音克隆，需下载约 165 MB 运行库与模型包。")}
                              </p>
                            </div>
                            <button
                              type="button"
                              disabled={localTtsStatus.installing}
                              onClick={() => void onInstallLocalTts()}
                              className="h-7 shrink-0 rounded-lg bg-[var(--plip-accent)] px-2.5 text-xs font-medium text-white disabled:opacity-55 cursor-pointer"
                            >
                              {localTtsStatus.installing ? translate("正在下载…") : translate("下载离线语音包")}
                            </button>
                          </div>
                          {localTtsProgress && (
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
                              <div
                                className="h-full rounded-full bg-[var(--plip-accent)] transition-all duration-300"
                                style={{ width: `${Math.max(4, Math.round(localTtsProgress.progress * 100))}%` }}
                              />
                            </div>
                          )}
                        </div>
                      ) : (
                        <>
                          <div id="profile-local-voice-options" className="grid gap-x-2.5 gap-y-1 @[720px]/page:grid-cols-2">
                            {visibleLocalVoices.map((voice) => {
                              const name = localizeLabel(voice.name);
                              const active = ttsSettings.localVoice === voice.id;
                              return (
                                <div key={voice.id} className={`plip-voice-option grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 rounded-lg pl-2.5 pr-1.5 pointer-coarse:pr-0.5 ${active ? 'bg-[var(--plip-accent-soft)]' : ''}`}>
                                  <button
                                    type="button"
                                    aria-pressed={active}
                                    onClick={() => onUpdateTtsSettings({ localVoice: voice.id })}
                                    className="flex min-h-10 min-w-0 cursor-pointer flex-col justify-center gap-0.5 py-1.5 text-start text-[var(--plip-ink)] aria-pressed:text-[var(--plip-accent)] pointer-coarse:min-h-11"
                                  >
                                    <span className="flex flex-wrap items-center gap-x-1.5 text-xs leading-4 font-semibold">
                                      <span>{name}</span>
                                      {active && <Check className="size-3 shrink-0" aria-hidden="true" />}
                                    </span>
                                    <span className="text-[11px] leading-[15px] text-[var(--plip-ink-soft)]">
                                      {localizeLabel(voice.tagline)}
                                    </span>
                                  </button>
                                  <button
                                    type="button"
                                    aria-label={translate("试听 {name}", { name })}
                                    title={translate("试听 {name}", { name })}
                                    onClick={() => onPreviewLocalVoice(voice.id, voice.lang)}
                                    className="grid size-7 place-items-center rounded-md text-[var(--plip-accent)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-accent-soft)] disabled:opacity-35 pointer-coarse:size-11"
                                  >
                                    <Volume2 className="size-3.5" aria-hidden="true" />
                                  </button>
                                </div>
                              );
                            })}
                            {customLocalVoices.map((voice) => {
                              const active = ttsSettings.localVoice === voice.id;
                              return (
                                <div key={voice.id} className={`plip-voice-option grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 rounded-lg pl-2.5 pr-1.5 pointer-coarse:pr-0.5 ${active ? 'bg-[var(--plip-accent-soft)]' : ''}`}>
                                  <button
                                    type="button"
                                    aria-pressed={active}
                                    onClick={() => onUpdateTtsSettings({ localVoice: voice.id })}
                                    className="flex min-h-10 min-w-0 cursor-pointer flex-col justify-center gap-0.5 py-1.5 text-start text-[var(--plip-ink)] aria-pressed:text-[var(--plip-accent)] pointer-coarse:min-h-11"
                                  >
                                    <span className="flex flex-wrap items-center gap-x-1.5 text-xs leading-4 font-semibold">
                                      <span className="truncate">{voice.name}</span>
                                      <span className="rounded bg-[var(--plip-surface-muted)] px-1 py-0.5 text-[10px] font-medium text-[var(--plip-ink-soft)]">
                                        {translate("自建")}
                                      </span>
                                      {active && <Check className="size-3 shrink-0" aria-hidden="true" />}
                                    </span>
                                    <span className="truncate text-[11px] leading-[15px] text-[var(--plip-ink-soft)]">
                                      {voice.promptText}
                                    </span>
                                  </button>
                                  <div className="flex items-center gap-0.5">
                                    <button
                                      type="button"
                                      aria-label={translate("试听 {name}", { name: voice.name })}
                                      title={translate("试听 {name}", { name: voice.name })}
                                      onClick={() => onPreviewLocalVoice(voice.id, 'zh')}
                                      className="grid size-7 place-items-center rounded-md text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)] cursor-pointer"
                                    >
                                      <Volume2 className="size-3.5" aria-hidden="true" />
                                    </button>
                                    <button
                                      type="button"
                                      aria-label={translate("删除 {name}", { name: voice.name })}
                                      title={translate("删除 {name}", { name: voice.name })}
                                      onClick={() => handleDeleteCustomVoice(voice.id)}
                                      className="grid size-7 place-items-center rounded-md text-[var(--plip-ink-muted)] hover:bg-red-500/10 hover:text-red-500 cursor-pointer"
                                    >
                                      <Trash2 className="size-3.5" aria-hidden="true" />
                                    </button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>

                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <button
                              type="button"
                              aria-expanded={showAllLocalVoices}
                              aria-controls="profile-local-voice-options"
                              onClick={() => setShowAllLocalVoices((value) => !value)}
                              className="flex min-h-[1.875rem] cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-muted)]"
                            >
                              {translate(showAllLocalVoices ? '收起音色' : '显示全部音色')}
                              <ChevronDown className={`size-3 transition-transform motion-reduce:transition-none ${showAllLocalVoices ? 'rotate-180' : ''}`} aria-hidden="true" />
                            </button>

                            {!cloneOpen && (
                              <button
                                type="button"
                                onClick={openCloneComposer}
                                className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--plip-surface-muted)]/75 px-2.5 text-xs font-medium text-[var(--plip-ink)] hover:bg-[var(--plip-surface-muted)] cursor-pointer transition-colors"
                              >
                                <Plus className="size-3.5" aria-hidden="true" />
                                <span>{translate("添加自定义克隆音色")}</span>
                              </button>
                            )}
                          </div>

                          {cloneOpen && (
                            <div className="space-y-2.5 rounded-xl bg-[var(--plip-surface-muted)]/55 p-3 text-xs">
                              <div className="flex items-center justify-between gap-2">
                                <span className="font-medium text-[var(--plip-ink)]">
                                  {translate("添加自定义克隆音色")}
                                </span>
                                <button
                                  type="button"
                                  aria-label={translate("取消")}
                                  onClick={closeCloneComposer}
                                  className="grid size-6 place-items-center rounded-md text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)] cursor-pointer"
                                >
                                  <X className="size-3.5" aria-hidden="true" />
                                </button>
                              </div>

                              <input
                                type="text"
                                value={cloneName}
                                onChange={(event) => setCloneName(event.target.value)}
                                placeholder={translate("音色名称（如：我的声音）")}
                                className="h-8 w-full rounded-lg bg-[var(--plip-surface)] px-2.5 text-xs text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:outline-none focus:ring-1 focus:ring-[var(--plip-accent)]"
                              />

                              <div className="flex flex-wrap items-center gap-2">
                                <button
                                  type="button"
                                  disabled={cloneBusy}
                                  onClick={() => void handleToggleMicRecord()}
                                  className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[11px] font-medium cursor-pointer transition-colors disabled:opacity-50 ${
                                    micRecording
                                      ? 'bg-red-500 text-white'
                                      : 'bg-[var(--plip-surface)] text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)]'
                                  }`}
                                >
                                  <Mic2 className="size-3.5" aria-hidden="true" />
                                  <span>
                                    {micRecording
                                      ? translate("停止录制 ({sec}s)", { sec: micElapsedSec.toFixed(1) })
                                      : translate("麦克风录制")}
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  disabled={cloneBusy || micRecording}
                                  onClick={() => void handleImportCloneFile()}
                                  className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--plip-surface)] px-2.5 text-[11px] font-medium text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)] cursor-pointer disabled:opacity-50"
                                >
                                  <Upload className="size-3.5" aria-hidden="true" />
                                  <span>{translate("导入音频文件")}</span>
                                </button>
                                <span className="truncate text-[11px] text-[var(--plip-ink-soft)]">
                                  {cloneAudioReady
                                    ? translate("已就绪：{name}", { name: cloneFileName || 'custom.wav' })
                                    : translate("尚未录制或导入参考音频（建议 3～10 秒清晰人声）")}
                                </span>
                              </div>

                              <p className="text-[11px] text-[var(--plip-ink-muted)]">
                                {translate("录制建议：请安静朗读下方参考文本约 4～8 秒，完成后点击停止录制。")}
                              </p>

                              <input
                                type="text"
                                value={clonePromptText}
                                onChange={(event) => setClonePromptText(event.target.value)}
                                placeholder={translate("输入与参考音频完全一致的文字内容…")}
                                className="h-8 w-full rounded-lg bg-[var(--plip-surface)] px-2.5 text-xs text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:outline-none focus:ring-1 focus:ring-[var(--plip-accent)]"
                              />

                              {cloneError && (
                                <p role="alert" className="text-[11px] text-red-600 dark:text-red-400">
                                  {cloneError}
                                </p>
                              )}

                              <div className="flex items-center justify-end gap-2">
                                <button
                                  type="button"
                                  onClick={closeCloneComposer}
                                  className="h-7 rounded-lg px-2.5 text-[11px] font-medium text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] cursor-pointer"
                                >
                                  {translate("取消")}
                                </button>
                                <button
                                  type="button"
                                  disabled={cloneBusy || micRecording}
                                  onClick={handleSaveCustomVoice}
                                  className="h-7 rounded-lg bg-[var(--plip-accent)] px-3 text-[11px] font-medium text-white disabled:opacity-50 cursor-pointer"
                                >
                                  {translate("保存并试听")}
                                </button>
                              </div>
                            </div>
                          )}

                          {ttsSettings.localVoice === 'custom' && (
                            <div className="space-y-2 rounded-xl bg-[var(--plip-surface-muted)]/55 p-3 text-xs">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="truncate text-[11px] text-[var(--plip-ink-soft)]">
                                  {localTtsStatus.customPromptReady
                                    ? translate("已导入参考音频：{name}", { name: ttsSettings.localPromptName || 'custom.wav' })
                                    : translate("尚未导入参考音频（支持 wav / m4a / mp3，建议 3～10 秒）")}
                                </span>
                                <button
                                  type="button"
                                  onClick={() => void onImportLocalVoicePrompt()}
                                  className="h-7 shrink-0 rounded-lg bg-[var(--plip-surface)] px-2.5 text-[11px] font-medium text-[var(--plip-ink)] hover:bg-[var(--plip-surface-muted)] cursor-pointer"
                                >
                                  {translate("选择参考音频")}
                                </button>
                              </div>
                              <input
                                type="text"
                                value={ttsSettings.localPromptText}
                                onChange={(event) => onUpdateTtsSettings({ localPromptText: event.target.value })}
                                placeholder={translate("输入与参考音频完全一致的文字内容…")}
                                className="h-8 w-full rounded-lg bg-[var(--plip-surface)] px-2.5 text-xs text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:outline-none focus:ring-1 focus:ring-[var(--plip-accent)]"
                              />
                            </div>
                          )}

                          <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                            {translate("由本机 sherpa-onnx ZipVoice 离线合成，无需联网且隐私完全留在本机。")}
                          </p>
                        </>
                      )}
                    </div>
                  ) : (
                    <div className="space-y-2">
                      {!edgeStatus.ready && (
                        <p role="status" className="text-xs text-[var(--plip-ink-soft)]">
                          {translate("当前设备的微软语音不可用。")}
                        </p>
                      )}
                      <div id="profile-voice-options" className="grid gap-x-2.5 gap-y-1 @[720px]/page:grid-cols-2">
                        {visibleVoices.map((voice) => {
                          const name = localizeLabel(voice.name);
                          const active = ttsSettings.edgeVoice === voice.id;
                          return (
                            <div key={voice.id} className={`plip-voice-option grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 rounded-lg pl-2.5 pr-1.5 pointer-coarse:pr-0.5 ${active ? 'bg-[var(--plip-accent-soft)]' : ''}`}>
                              <button
                                type="button"
                                aria-pressed={active}
                                onClick={() => onUpdateTtsSettings({ edgeVoice: voice.id })}
                                className="flex min-h-10 min-w-0 cursor-pointer flex-col justify-center gap-0.5 py-1.5 text-start text-[var(--plip-ink)] aria-pressed:text-[var(--plip-accent)] pointer-coarse:min-h-11"
                              >
                                <span className="flex flex-wrap items-center gap-x-1.5 text-xs leading-4 font-semibold">
                                  <span>{name}</span>
                                  {active && <Check className="size-3 shrink-0" aria-hidden="true" />}
                                </span>
                                <span className="text-[11px] leading-[15px] text-[var(--plip-ink-soft)]">
                                  {localizeLabel(voice.tagline)}
                                </span>
                              </button>
                              <button
                                type="button"
                                aria-label={translate("试听 {name}", { name })}
                                title={translate("试听 {name}", { name })}
                                disabled={!edgeStatus.ready}
                                onClick={() => onPreviewEdgeVoice(voice.id, voice.lang)}
                                className="grid size-7 place-items-center rounded-md text-[var(--plip-accent)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-accent-soft)] disabled:opacity-35 pointer-coarse:size-11"
                              >
                                <Volume2 className="size-3.5" aria-hidden="true" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                      <button type="button" aria-expanded={showAllVoices} aria-controls="profile-voice-options"
                        onClick={() => setShowAllVoices(value => !value)}
                        className="flex min-h-[1.875rem] cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-muted)]">
                        {translate(showAllVoices ? '收起音色' : '显示全部音色')}
                        <ChevronDown className={`size-3 transition-transform motion-reduce:transition-none ${showAllVoices ? 'rotate-180' : ''}`} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </div>
              </SettingsModule>

              <KnowledgeBaseSettings books={books} ref={knowledgeModuleRef} />

              <SettingsModule icon={ExternalLink} label={translate("外部 AI")} titleId="profile-external-title">
                <ExternalAiSettings showHeading={false} />
              </SettingsModule>

              <MacSoftwareUpdate update={macUpdate} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
});
