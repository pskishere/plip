import type { MacUpdate } from '../../hooks/useMacUpdate';
import type { AndroidUpdate } from '../../hooks/useAndroidUpdate';
import type { PwaController } from '../../hooks/usePwa';
import { MacSoftwareUpdate } from './MacSoftwareUpdate';
import { AndroidSoftwareUpdate } from './AndroidSoftwareUpdate';
import { WebAppPwaCard } from './WebAppPwaCard';
import { CloudSyncSettings } from './CloudSyncSettings';
import { DesktopTasksAndOfflineSection } from './DesktopTasksAndOfflineSection';
import type { useCloudLibrarySync } from '../../hooks/useCloudLibrarySync';
import { AgentSettingsFields, ExternalAiSettings } from './AgentSettingsFields';
import { BuiltinPluginsSection } from './BuiltinPluginsSection';
import { SettingsModule } from './SettingsModule';
import { PluginErrorBoundary } from '../common/PluginErrorBoundary';
import type { BuiltinPluginPrefs } from '../../core/plugins/builtinPlugins';
import { useBuiltinPlugins } from '../../core/plugins/builtinPluginsContext';
import { useSettingsSections } from '../../core/plugins/hostSlots';
import { OfflineModelsSettings } from './OfflineModelsSettings';
import type { SettingsChange } from '../../hooks/usePersistedSettings';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import { formatDate, localizeLabel, setLanguagePreference, useLanguageOptions, useLanguagePreference, useLocale, type LanguagePreference, type Message, translate } from '../../lib/i18n';
import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import {
  BarChart3,
  BookOpen,
  Bot,
  Calendar,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  ExternalLink,
  FileText,
  Flame,
  Grid2x2,
  Headphones,
  Layers,
  MessageSquare,
  Mic2,
  Palette,
  Plus,
  Sliders,
  Trash2,
  Type,
  Upload,
  Volume2,
  X,
  type IconComponent,
} from '../icons/IconfontIcons';
import type {
  AiSettings,
  Annotation,
  BookMeta,
  CustomLocalVoice,
  DailyReadingStats,
  EdgeTtsStatus,
  EdgeVoiceLang,
  LocalTtsModelVariant,
  LocalTtsProgress,
  LocalTtsQuality,
  LocalTtsStatus,
  TtsSentencePauseMs,
  TtsSettings,
} from '../../types/book';
import { ACCENT_COLORS, DEFAULT_TTS_SETTINGS, type AccentColor } from '../../types/book';
import { EDGE_NEURAL_VOICES } from '../../lib/audio/edgeVoices';
import {
  isCustomLocalVoice,
  LOCAL_EN_VOICES,
  LOCAL_ZH_VOICES,
} from '../../lib/audio/localVoices';
import { startMicWavRecording, type ActiveMicRecording } from '../../lib/audio/micRecorder';
import {
  deleteLocalVoicePrompt,
  isTauriApp,
  pickAndImportLocalVoicePrompt,
  saveRecordedLocalVoicePrompt,
  setLocalTtsModelVariant,
} from '../../lib/native/tauriBridge';
import { isExternalFeaturePluginsMode } from '../../lib/native/featurePluginRuntime';
import { speechModelDownload, translationModelDownload } from '../../hooks/useOfflineModelDownload';
import { isIosDevice } from '../../lib/iosKeyboard';
import { triggerHaptic } from '../../lib/native/haptics';
import { isAndroidRuntime } from '../../lib/native/tauriBridge';
import { isHandheldDevice } from '../../lib/mobilePerf';
import { READING_STATS_ENABLED } from '../../lib/distribution';
import { formatDuration, getLocalDateKey } from '../../lib/utils';
import { SelectMenu } from '../common/SelectMenu';
import { ScreenPresence } from '../common/MotionPresence';
import type { BookConversionSupport } from '../../lib/native/bookConversion';
import { normalizeTranslationEngine, translationLanguages, type DefaultTranslationPreferences, type TranslationLanguage } from '../../lib/ai/bookTranslation';
import { getDefaultTranslationPreferences, saveDefaultTranslationPreferences } from '../../lib/storage/db';
import { missingChatField } from '../../lib/ai/modelSettings';

interface ProfileStatsViewProps {
  macUpdate: MacUpdate;
  androidUpdate: AndroidUpdate;
  pwa?: PwaController;
  onToast?: (message: string) => void;
  cloudSync: ReturnType<typeof useCloudLibrarySync>;
  section: 'stats' | 'settings';
  requestedAiPanel?: 'chat' | 'knowledge' | 'tasks';
  onSectionChange: (section: 'stats' | 'settings') => void;
  books: BookMeta[];
  annotations: Annotation[];
  dailyStats: DailyReadingStats[];
  ttsSettings: TtsSettings;
  aiSettings: AiSettings;
  edgeStatus: EdgeTtsStatus;
  localTtsStatus: LocalTtsStatus;
  localTtsProgress: LocalTtsProgress | null;
  localTtsError: string | null;
  onUpdateTtsSettings: (patch: Partial<TtsSettings>) => void;
  onUpdateAiSettings: (change: SettingsChange<AiSettings>) => void;
  onPreviewEdgeVoice: (voiceId: string, lang: EdgeVoiceLang) => void;
  onInstallLocalTts: () => Promise<void>;
  onRemoveLocalTts: () => Promise<void>;
  onImportLocalVoicePrompt: () => Promise<void>;
  onPreviewLocalVoice: (voiceId: string, lang?: 'zh' | 'en') => void;
  importSupport?: BookConversionSupport;
  onUpdateBuiltinPlugins: (patch: Partial<BuiltinPluginPrefs>) => void;
  /** Opens a desktop task's book on its saved reading page. */
  onOpenBook?: (book: BookMeta) => void;
  /** The app accent, shown as swatches on the settings index. */
  accent: AccentColor;
  appearance: 'light' | 'dark';
  onAccentChange: (accent: AccentColor) => void;
  /** Reports active settings subpage so iOS swipe-back & Android back can pop it. */
  onSettingsSubpageChange?: (page: string | null) => void;
  /** Exposes a back action that pops the active settings subpage back to the index. */
  closeSettingsSubpageRef?: MutableRefObject<(() => void) | null>;
}


const LazyPluginManagerSection =
  import.meta.env.MODE === 'app-store'
    ? null
    : lazy(() =>
        import('./PluginManagerSection').then((mod) => ({ default: mod.PluginManagerSection })),
      );

function heatColor(level: number) {
  return `color-mix(in srgb, var(--plip-accent) ${level * 25}%, var(--plip-stat-empty))`;
}

function displayedVoices<T extends { id: string }>(voices: readonly T[], selectedId: string, expanded: boolean) {
  if (expanded) return voices;
  const limit = 3;
  const selected = voices.findIndex((voice) => voice.id === selectedId);
  return selected < limit ? voices.slice(0, limit) : [...voices.slice(0, limit - 1), voices[selected]];
}

type SettingsPage = 'tasks' | 'ai' | 'voice' | 'library' | 'plugins';

const SETTINGS_PAGES: { id: SettingsPage; icon: IconComponent; label: Message; description: Message }[] = [
  { id: 'tasks', icon: Layers, label: '任务管理', description: '桌面任务、离线内容' },
  { id: 'ai', icon: Bot, label: 'AI 与翻译', description: '对话模型、阅读翻译、外部 AI' },
  { id: 'voice', icon: Headphones, label: '语音与离线', description: '朗读方式、离线资源' },
  { id: 'library', icon: BookOpen, label: '知识库', description: '书库内容的整理' },
  { id: 'plugins', icon: Grid2x2, label: '插件', description: '笔记、AI、书源与影音' },
];

function readSettingsPageFromHash(): SettingsPage | null {
  if (typeof window === 'undefined') return null;
  const hash = window.location.hash;
  if (!hash.startsWith('#/profile/settings')) return null;
  const slug = hash.split('/')[3];
  if (slug === 'chat') return 'ai';
  if (slug === 'knowledge') return 'library';
  if (slug === 'general') return null;
  return SETTINGS_PAGES.some((page) => page.id === slug) ? (slug as SettingsPage) : null;
}

export const ProfileStatsView = memo(function ProfileStatsView({
  macUpdate,
  androidUpdate,
  pwa,
  onToast,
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
  localTtsError,
  onUpdateTtsSettings,
  onUpdateAiSettings,
  onPreviewEdgeVoice,
  onInstallLocalTts,
  onRemoveLocalTts,
  onImportLocalVoicePrompt,
  onPreviewLocalVoice,
  onUpdateBuiltinPlugins,
  onOpenBook,
  accent,
  appearance,
  onAccentChange,
  onSettingsSubpageChange,
  closeSettingsSubpageRef,
}: ProfileStatsViewProps) {
  const { prefs: builtinPlugins, isPluginEnabled } = useBuiltinPlugins();
  const externalFeatureMode = isExternalFeaturePluginsMode();
  const section = READING_STATS_ENABLED ? requestedSection : 'settings';
  const locale = useLocale();
  const languagePreference = useLanguagePreference();
  const availableLanguages = useLanguageOptions();
  const [translationPrefs, setTranslationPrefs] = useState<DefaultTranslationPreferences>({
    language: 'auto',
    autoShow: false,
    engine: 'llm',
  });
  const [translationPrefsReady, setTranslationPrefsReady] = useState(false);
  const { status: localMtStatus, progress: localMtProgress, error: localMtError } = translationModelDownload.useDownloadStatus();
  const hunyuanUnavailable = translationPrefs.engine === 'hy_mt' && localMtStatus?.supported === false;
  useEffect(() => {
    let active = true;
    void getDefaultTranslationPreferences()
      .then((saved) => {
        if (!active || !saved) return;
        setTranslationPrefs({
          language: saved.language === 'auto' || Object.hasOwn(translationLanguages, saved.language) ? saved.language : 'auto',
          autoShow: Boolean(saved.autoShow),
          engine: saved.engine
            ? normalizeTranslationEngine(saved.engine)
            : (missingChatField(aiSettings) === null ? 'llm' : 'local'),
        });
      })
      .catch(() => {})
      .finally(() => {
        if (active) setTranslationPrefsReady(true);
      });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    if (isTauriApp()) void speechModelDownload.refresh();
  }, []);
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
  const [showVoicePrefs, setShowVoicePrefs] = useState(false);
  const [modelSwitchError, setModelSwitchError] = useState<string | null>(null);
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
      patch.localVoice = DEFAULT_TTS_SETTINGS.localVoice;
    }
    onUpdateTtsSettings(patch);
  };

  const visibleVoices = displayedVoices(EDGE_NEURAL_VOICES, ttsSettings.edgeVoice, showAllVoices);
  const customVoiceActive = isCustomLocalVoice(ttsSettings.localVoice);
  const activeLocalEnVoice = ttsSettings.localEnglishVoice ?? 'british-male';
  const visibleLocalZhVoices = displayedVoices(
    LOCAL_ZH_VOICES,
    customVoiceActive ? 'gentle-female' : ttsSettings.localVoice,
    showAllLocalVoices,
  );
  const visibleLocalEnVoices = displayedVoices(LOCAL_EN_VOICES, activeLocalEnVoice, showAllLocalVoices);

  const native = isTauriApp();
  const iosDevice = isIosDevice();
  const mobileBackNative = native && (iosDevice || isAndroidRuntime());
  // Each iOS navigation layer includes the status-bar backdrop in its transition.
  const pageTopInset = native && iosDevice ? 'plip-safe-top' : '';
  const handheld = isHandheldDevice();
  const shownTranslationEngine = handheld && translationPrefs.engine && translationPrefs.engine !== 'llm'
    ? 'llm'
    : (translationPrefs.engine ?? 'llm');
  const translationAllowed = true;
  const audiobookAllowed = true;
  const cloudSignedIn = Boolean(cloudSync.connected);
  const externalPluginsAvailable = native && LazyPluginManagerSection !== null;
  const visibleSettingsPages = SETTINGS_PAGES
    .filter((page) => (page.id !== 'tasks' || cloudSignedIn) && (page.id !== 'library' || builtinPlugins.ai))
    .map((page) => (
      page.id === 'plugins' && !externalPluginsAvailable
        ? { ...page, description: '笔记、AI 内置功能' as Message }
        : page
    ));
  const retainStats = READING_STATS_ENABLED && mobileBackNative && section === 'settings';
  const chatModuleRef = useRef<HTMLElement>(null);
  const [settingsPage, setSettingsPage] = useState<SettingsPage | null>(() => readSettingsPageFromHash());
  // The settings list stays mounted once a subpage has been opened, so it can
  // slide back in when the reader leaves the subpage.
  const [settingsIndexVisited, setSettingsIndexVisited] = useState(false);
  const shownSettingsPage =
    (settingsPage === 'tasks' && !cloudSignedIn) || (settingsPage === 'library' && !builtinPlugins.ai)
      ? null
      : settingsPage;
  const retainSettingsIndex = mobileBackNative && section === 'settings' && shownSettingsPage !== null;
  useEffect(() => {
    if (shownSettingsPage !== null) setSettingsIndexVisited(true);
  }, [shownSettingsPage]);

  const openSettingsPage = (page: SettingsPage | null) => {
    setSettingsPage(page);
    if (typeof window !== 'undefined') {
      const hash = page ? `#/profile/settings/${page}` : '#/profile/settings';
      if (window.location.hash !== hash) window.history.pushState(null, '', hash);
    }
  };

  useEffect(() => {
    onSettingsSubpageChange?.(section === 'settings' ? shownSettingsPage : null);
    return () => onSettingsSubpageChange?.(null);
  }, [onSettingsSubpageChange, section, shownSettingsPage]);

  useEffect(() => {
    if (!closeSettingsSubpageRef) return;
    closeSettingsSubpageRef.current = () => openSettingsPage(null);
    return () => {
      closeSettingsSubpageRef.current = null;
    };
  }, [closeSettingsSubpageRef]);

  const activeSettingsPage: SettingsPage = shownSettingsPage ?? 'tasks';
  const settingsSectionContext = useMemo(
    () => ({
      page: activeSettingsPage,
      books,
      annotations,
      isExternalFeatureMode: externalFeatureMode,
    }),
    [activeSettingsPage, annotations, books, externalFeatureMode],
  );
  const pluginSettingsSections = useSettingsSections(settingsSectionContext, isPluginEnabled);

  useEffect(() => {
    if (!requestedAiPanel || section !== 'settings') return;
    if (requestedAiPanel === 'chat') setSettingsPage('ai');
    else if (requestedAiPanel === 'knowledge') setSettingsPage('library');
    else setSettingsPage(requestedAiPanel);
  }, [requestedAiPanel, section]);

  useEffect(() => {
    const syncFromHash = () => setSettingsPage(readSettingsPageFromHash());
    window.addEventListener('hashchange', syncFromHash);
    return () => window.removeEventListener('hashchange', syncFromHash);
  }, []);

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

  const sectionSwitcher = (shownSection: 'stats' | 'settings') => READING_STATS_ENABLED ? (
    <div role="group" aria-label={translate("我的")} className="ms-auto flex items-center rounded-full bg-[var(--plip-surface-muted)] p-0.5 text-xs">
      <button
        type="button"
        aria-pressed={shownSection === 'stats'}
        onClick={() => {
          if (shownSection !== 'stats') triggerHaptic('selection');
          onSectionChange('stats');
        }}
        className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 font-semibold transition cursor-pointer @[520px]/page:px-3 @[520px]/page:py-1.5 ${
          shownSection === 'stats'
            ? 'bg-[var(--plip-surface)] text-[var(--plip-accent)] shadow-xs'
            : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
        }`}
      >
        <BarChart3 className="size-3 page-desktop:size-3.5" aria-hidden="true" />
        <span>{translate("阅读统计")}</span>
      </button>
      <button
        type="button"
        aria-pressed={shownSection === 'settings'}
        onClick={() => {
          if (shownSection !== 'settings') triggerHaptic('selection');
          openSettingsPage(null);
          onSectionChange('settings');
        }}
        className={`flex items-center gap-1.5 rounded-full px-2.5 py-1 font-semibold transition cursor-pointer @[520px]/page:px-3 @[520px]/page:py-1.5 ${
          shownSection === 'settings'
            ? 'bg-[var(--plip-surface)] text-[var(--plip-accent)] shadow-xs'
            : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
        }`}
      >
        <Sliders className="size-3 page-desktop:size-3.5" aria-hidden="true" />
        <span>{translate("设置")}</span>
      </button>
    </div>
  ) : null;

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]">
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {READING_STATS_ENABLED && (section === 'stats' || retainStats) && (
          <div
            key="stats"
            data-ios-back-reveal={retainStats ? '' : undefined}
            inert={retainStats}
            className={`${pageTopInset} flex min-h-0 flex-col overflow-hidden bg-[var(--plip-surface)] ${retainStats ? 'plip-ios-back-retained absolute inset-0' : 'flex-1'}`}
          >
            <div className="plip-page-gutter shrink-0 pt-0.5 pb-2 page-desktop:pt-3 page-desktop:pb-2.5">
              <div className="flex min-h-7 items-center gap-2">
                <h1 className="text-[18.5px] leading-7 font-bold tracking-tight text-[var(--plip-ink)]">
                  {translate("我的")}
                </h1>
                {sectionSwitcher('stats')}
              </div>
            </div>
            <div className="plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-2.5 @[820px]/page:pt-4">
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
                    <dl className={`mt-3 grid gap-2 ${builtinPlugins.notes ? 'grid-cols-3' : 'grid-cols-2'}`}>
                      {[
                        { label: translate("书架藏书"), count: books.length },
                        { label: translate("已读完"), count: finishedCount },
                        ...(builtinPlugins.notes
                          ? [{ label: translate("划线想法"), count: annotations.length }]
                          : []),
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
          </div>
        )}
        {section === 'settings' && (
          <div
            key="settings"
            data-ios-back-screen={retainStats ? '' : undefined}
            className={`${retainStats ? 'plip-motion-screen relative z-10' : 'relative'} plip-settings-module plip-settings-stage flex min-h-0 flex-1 flex-col overflow-hidden`}
          >
            {(shownSettingsPage === null || retainSettingsIndex || settingsIndexVisited) && (
              <div
                key="settings-index"
                data-ios-back-reveal={retainSettingsIndex ? '' : undefined}
                inert={retainSettingsIndex || shownSettingsPage !== null}
                className={`${pageTopInset} plip-settings-stage plip-settings-index flex min-h-0 flex-col overflow-hidden ${
                  retainSettingsIndex ? 'plip-ios-back-retained absolute inset-0' : 'flex-1'
                } ${shownSettingsPage !== null && !retainSettingsIndex ? 'plip-underlay-parked' : ''}`}
              >
                <div className="plip-page-gutter shrink-0 pt-0.5 pb-2 page-desktop:pt-3 page-desktop:pb-2.5">
                  <div className="flex min-h-7 items-center gap-2">
                    <h1 className="text-[18.5px] leading-7 font-bold tracking-tight text-[var(--plip-ink)]">
                      {translate(READING_STATS_ENABLED ? "我的" : "设置")}
                    </h1>
                    {sectionSwitcher('settings')}
                  </div>
                </div>
                <div className="plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain">
                  <div className="plip-profile-settings">
                    <section aria-label={translate("设置")}>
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
                            options={[{ value: 'system', label: translate("跟随系统") }, ...availableLanguages]}
                            className="plip-settings-language"
                          />
                        </div>
                        <div className="plip-settings-row plip-settings-row-accent">
                          <Palette className="plip-settings-row-icon" aria-hidden="true" />
                          <span id="profile-accent-label" className="plip-settings-row-label">{translate("主题色")}</span>
                          <div
                            role="radiogroup"
                            aria-labelledby="profile-accent-label"
                            className="plip-settings-accent"
                          >
                            {ACCENT_COLORS.map((color) => {
                              const selected = accent === color.id;
                              const fill = appearance === 'dark' ? color.dark : color.light;
                              const value = parseInt(fill.slice(1), 16);
                              const luminance = (((value >> 16) & 255) * 0.2126 + ((value >> 8) & 255) * 0.7152 + (value & 255) * 0.0722) / 255;
                              return (
                                <button
                                  key={color.id}
                                  type="button"
                                  role="radio"
                                  aria-checked={selected}
                                  aria-label={translate(color.label)}
                                  title={translate(color.label)}
                                  onClick={() => {
                                    triggerHaptic('selection');
                                    onAccentChange(color.id);
                                  }}
                                  className="grid size-5 cursor-pointer place-items-center rounded-full"
                                  style={{ background: fill }}
                                >
                                  {selected && <Check className="size-3" style={{ color: luminance > 0.62 ? 'var(--plip-ink)' : '#fff' }} />}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      </div>
                    </section>
                    <CloudSyncSettings cloudSync={cloudSync} />
                    <nav aria-label={translate('设置')} className="plip-settings-grouped-list flex flex-col">
                      {visibleSettingsPages.map((page) => {
                        const PageIcon = page.icon;
                        return (
                          <button
                            key={page.id}
                            type="button"
                            onClick={() => {
                              triggerHaptic('selection');
                              openSettingsPage(page.id);
                            }}
                            className="plip-settings-nav-row flex w-full cursor-pointer items-center gap-3 px-4 py-3.5 text-left transition-colors"
                          >
                            <PageIcon className="plip-settings-row-icon shrink-0" aria-hidden="true" />
                            <span className="min-w-0 flex-1">
                              <span className="block plip-settings-row-label">{translate(page.label)}</span>
                              <span className="block text-[11.5px] text-[var(--plip-ink-soft)]">{translate(page.description)}</span>
                            </span>
                            <ChevronRight className="size-4 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                          </button>
                        );
                      })}
                    </nav>
                    <MacSoftwareUpdate update={macUpdate} />
                    <AndroidSoftwareUpdate update={androidUpdate} />
                    {pwa && <WebAppPwaCard pwa={pwa} onToast={onToast} />}
                  </div>
                </div>
              </div>
            )}

            <ScreenPresence>{shownSettingsPage !== null && (
              <div
                key={`settings-${shownSettingsPage}`}
                data-ios-back-screen={retainSettingsIndex ? '' : undefined}
                className={`${retainSettingsIndex ? 'plip-motion-screen relative z-10 flex-1' : 'absolute inset-0 z-10'} ${pageTopInset} plip-settings-stage flex min-h-0 flex-col overflow-hidden`}
              >
                <div className="plip-page-gutter shrink-0 pt-0.5 pb-2 page-desktop:pt-3 page-desktop:pb-2.5">
                  <div className="flex min-h-7 items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        triggerHaptic('light');
                        openSettingsPage(null);
                      }}
                      aria-label={translate('返回设置')}
                      className="-ml-1.5 inline-flex size-9 page-desktop:size-7 cursor-pointer items-center justify-center rounded-lg text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-muted)] hover:text-[var(--plip-ink)]"
                    >
                      <ChevronLeft className="size-4.5" aria-hidden="true" />
                    </button>
                    <h1 className="text-[18.5px] leading-7 font-bold tracking-tight text-[var(--plip-ink)]">
                      {translate(SETTINGS_PAGES.find((page) => page.id === shownSettingsPage)!.label)}
                    </h1>
                    {sectionSwitcher('settings')}
                  </div>
                </div>
                <div
                  data-keyboard-scroll=""
                  className="plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain"
                >
                  <div className="plip-profile-settings">
                  {shownSettingsPage === 'tasks' && cloudSignedIn && (
                    <DesktopTasksAndOfflineSection
                      cloudConnected={cloudSignedIn}
                      onOpenBook={onOpenBook
                        ? (bookId) => {
                            const book = books.find((item) => item.id === bookId);
                            if (book) onOpenBook(book);
                          }
                        : undefined}
                    />
                  )}

                  {shownSettingsPage === 'ai' && (
                    <>
                <SettingsModule icon={MessageSquare} label={translate("对话模型")} titleId="profile-chat-title"
                  ref={chatModuleRef} className="scroll-mt-3 outline-none">
                  <AgentSettingsFields settings={aiSettings} onChange={onUpdateAiSettings} />
                </SettingsModule>

                {translationAllowed && (
                <SettingsModule icon={FileText} label={translate("阅读翻译")} titleId="profile-translation-title">
                  <div className="space-y-1">
                    <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <span className="text-xs font-medium text-[var(--plip-ink-soft)]">{translate("翻译方式")}</span>
                      <div role="group" aria-label={translate("翻译方式")} className="plip-chat-config plip-chat-connection-modes ml-auto">
                        <button
                          type="button"
                          disabled={!translationPrefsReady}
                          aria-pressed={shownTranslationEngine === 'llm'}
                          onClick={() => { if (!handheld) updateTranslationPrefs({ engine: 'llm' }); }}
                        >
                          {translate("在线 AI 翻译")}
                        </button>
                        {!handheld && localMtStatus?.supported && (
                          <button
                            type="button"
                            disabled={!translationPrefsReady}
                            aria-pressed={translationPrefs.engine === 'hy_mt'}
                            onClick={() => updateTranslationPrefs({ engine: 'hy_mt' })}
                          >
                            {translate("离线高精度")}
                          </button>
                        )}
                        {!handheld && (
                          <button
                            type="button"
                            disabled={!translationPrefsReady}
                            aria-pressed={translationPrefs.engine === 'local'}
                            onClick={() => updateTranslationPrefs({ engine: 'local' })}
                          >
                            {translate("本地离线")}
                          </button>
                        )}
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
                    {!handheld && translationPrefs.engine === 'hy_mt' && localMtStatus?.supported && !localMtStatus.ready && (
                      <div className="mt-2 space-y-2.5 rounded-xl bg-[var(--plip-surface-muted)]/60 p-3 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="space-y-0.5">
                            <p className="font-medium text-[var(--plip-ink)]">
                              {translate("离线高精度翻译")}
                            </p>
                            <p className="text-[11px] text-[var(--plip-ink-soft)]">
                              {localMtProgress?.message || translate("首次需下载约 1.35 GB 的离线翻译内容，下载完成后即可离线翻译。")}
                            </p>
                          </div>
                          <button
                            type="button"
                            disabled={localMtStatus.installing}
                            onClick={() => void translationModelDownload.install().catch(() => {})}
                            className="h-7 shrink-0 rounded-lg bg-[var(--plip-accent)] px-2.5 text-xs font-medium text-white disabled:opacity-55 cursor-pointer"
                          >
                            {localMtStatus.installing ? translate("正在下载…") : translate("下载离线翻译")}
                          </button>
                        </div>
                        {localMtProgress && (
                          <div className="flex items-center gap-2">
                            <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--plip-surface)]">
                              <div
                                className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
                                style={{ width: `${Math.max(4, Math.round(localMtProgress.progress * 100))}%` }}
                              />
                            </div>
                            <span className="shrink-0 tabular-nums text-[11px] text-[var(--plip-ink-soft)]">
                              {Math.round(localMtProgress.progress * 100)}%
                            </span>
                          </div>
                        )}
                        {localMtError && (
                          <p role="alert" className="text-[11px] text-[var(--plip-danger)]">{localMtError}</p>
                        )}
                      </div>
                    )}
                    <p className="pt-1 text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                      {shownTranslationEngine === 'llm'
                        ? translate("默认使用上方选定的服务进行翻译，单本书可在阅读页单独调整。")
                        : shownTranslationEngine === 'hy_mt'
                          ? hunyuanUnavailable
                            ? translate("当前设备暂不支持高精度离线翻译，可切换到「本地离线」。")
                            : translate("在本机离线翻译当前段落，译文会自动保存。")
                          : translate("阅读时在这台设备上翻译看到的段落，每本书也可以在阅读页单独设置。第一次使用某种语言时，需要先下载离线翻译。")}
                    </p>
                  </div>
                </SettingsModule>
                )}

                {native && !handheld && (
                  <SettingsModule icon={ExternalLink} label={translate("外部 AI")} titleId="profile-external-title">
                    <ExternalAiSettings showHeading={false} />
                  </SettingsModule>
                )}
                    </>
                  )}

                  {shownSettingsPage === 'voice' && audiobookAllowed && (
                    <>
                <SettingsModule icon={Headphones} label={translate("语音朗读")} titleId="profile-voice-title">
                  <div className="space-y-3">
                    {handheld ? (
                      <div className="inline-flex h-7 items-center rounded-lg bg-[var(--plip-surface-muted)] p-0.5 text-xs">
                        <span className="h-6 rounded-md bg-[var(--plip-surface)] px-2.5 text-xs font-medium leading-6 text-[var(--plip-ink)] shadow-xs">
                          {translate("微软在线语音")}
                        </span>
                      </div>
                    ) : localTtsStatus.supported ? (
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
                    ) : (
                      // The option is not hidden: the reader has to know it
                      // exists and why this build cannot do it.
                      <div className="space-y-1.5">
                        <span className="block text-xs font-medium text-[var(--plip-ink)]">{translate("本地离线语音")}</span>
                        <p className="text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                          {isTauriApp()
                            ? translate("当前版本的 Plip 缺少离线朗读功能，暂时无法在本机朗读。")
                            : translate("离线语音需要在电脑版应用中使用：网页版不具备离线朗读功能。")}
                        </p>
                      </div>
                    )}

                    {!handheld && ttsSettings.engine === 'local_zipvoice' && localTtsStatus.supported ? (
                      <div className="space-y-3">
                        <div className="space-y-1.5">
                          <span className="block text-xs font-medium text-[var(--plip-ink)]">{translate("离线语音版本")}</span>
                          <div className="flex flex-wrap gap-1.5">
                            {([
                              { id: 'compact' as LocalTtsModelVariant, label: translate("轻量版 · 104 MB") },
                              { id: 'fp32' as LocalTtsModelVariant, label: translate("高清版 · 455 MB") },
                            ]).map((option) => {
                              const active = (localTtsStatus.modelVariant ?? 'compact') === option.id;
                              const installed = localTtsStatus.installedVariants?.includes(option.id);
                              return (
                                <button
                                  key={option.id}
                                  type="button"
                                  disabled={localTtsStatus.installing}
                                  aria-pressed={active}
                                  onClick={() => {
                                    if (active) return;
                                    setModelSwitchError(null);
                                    void setLocalTtsModelVariant(option.id)
                                      .then(() => speechModelDownload.refresh())
                                      .catch((err) => setModelSwitchError(localizeNativeError(err) || translate("切换版本失败")));
                                  }}
                                  className={`inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors disabled:opacity-55 cursor-pointer ${
                                    active
                                      ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                                      : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                                  }`}
                                >
                                  <span>{option.label}</span>
                                  {installed && <Check className="size-3 shrink-0" aria-hidden="true" />}
                                </button>
                              );
                            })}
                          </div>
                          {modelSwitchError && (
                            <p role="alert" className="text-[11px] text-[var(--plip-danger)]">{modelSwitchError}</p>
                          )}
                        </div>
                        {!localTtsStatus.ready ? (
                          <div className="space-y-2.5 rounded-xl bg-[var(--plip-surface-muted)]/60 p-3 text-xs">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="space-y-0.5">
                                <p className="font-medium text-[var(--plip-ink)]">
                                  {localTtsStatus.modelVariant === 'fp32'
                                    ? translate("离线语音高清版")
                                    : translate("离线语音轻量版")}
                                </p>
                                <p className="text-[11px] text-[var(--plip-ink-soft)]">
                                  {localTtsProgress?.message || localTtsStatus.message || translate("无需联网即可朗读中英文并使用自定义声音，首次使用需下载约 165 MB 的离线语音。")}
                                </p>
                              </div>
                              <button
                                type="button"
                                disabled={localTtsStatus.installing}
                                onClick={() => void onInstallLocalTts()}
                                className="h-7 shrink-0 rounded-lg bg-[var(--plip-accent)] px-2.5 text-xs font-medium text-white disabled:opacity-55 cursor-pointer"
                              >
                                {localTtsStatus.installing ? translate("正在下载…") : translate("下载离线语音")}
                              </button>
                            </div>
                            {localTtsProgress && (
                              <div className="flex items-center gap-2">
                                <div className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-[var(--plip-surface)]">
                                  <div
                                    className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-300"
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
                        ) : (
                          <>
                            <div id="profile-local-voice-options" className="space-y-3">
                              {([
                                { label: translate("中文音色"), voices: visibleLocalZhVoices, isEn: false },
                                { label: translate("英文音色"), voices: visibleLocalEnVoices, isEn: true },
                              ]).map((group) => (
                                <div key={group.label} className="space-y-1.5">
                                  <p className="px-0.5 text-[11px] font-medium text-[var(--plip-ink-soft)]">{group.label}</p>
                                  <div className="grid gap-x-2.5 gap-y-1 @[720px]/page:grid-cols-2">
                                    {group.voices.map((voice) => {
                                      const name = localizeLabel(voice.name);
                                      const active = !customVoiceActive && (group.isEn
                                        ? activeLocalEnVoice === voice.id
                                        : ttsSettings.localVoice === voice.id);
                                      return (
                                        <div key={voice.id} className={`plip-voice-option grid grid-cols-[minmax(0,1fr)_auto] items-center gap-1 rounded-lg pl-2.5 pr-1.5 pointer-coarse:pr-0.5 ${active ? 'bg-[var(--plip-accent-soft)]' : ''}`}>
                                          <button
                                            type="button"
                                            aria-pressed={active}
                                            onClick={() => onUpdateTtsSettings(
                                              group.isEn
                                                ? (customVoiceActive ? { localVoice: 'gentle-female', localEnglishVoice: voice.id } : { localEnglishVoice: voice.id })
                                                : { localVoice: voice.id }
                                            )}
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
                                  </div>
                                </div>
                              ))}
                              {customLocalVoices.length > 0 && (
                                <div className="space-y-1.5">
                                  <p className="px-0.5 text-[11px] font-medium text-[var(--plip-ink-soft)]">{translate("我的人声")}</p>
                                  <div className="grid gap-x-2.5 gap-y-1 @[720px]/page:grid-cols-2">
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
                                              className="grid size-7 place-items-center rounded-md text-[var(--plip-ink-muted)] hover:bg-[var(--plip-danger-soft)] hover:text-[var(--plip-danger)] cursor-pointer"
                                            >
                                              <Trash2 className="size-3.5" aria-hidden="true" />
                                            </button>
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              )}
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <button type="button" aria-expanded={showAllLocalVoices} aria-controls="profile-local-voice-options"
                                onClick={() => setShowAllLocalVoices((value) => !value)}
                                className="flex min-h-[1.875rem] cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-muted)]">
                                {translate(showAllLocalVoices ? '收起音色' : '显示全部音色')}
                                <ChevronDown className={`size-3 transition-transform motion-reduce:transition-none ${showAllLocalVoices ? 'rotate-180' : ''}`} aria-hidden="true" />
                              </button>
                            </div>

                            <div className="flex flex-wrap items-center justify-end gap-2">

                              {!cloneOpen && (
                                <button
                                  type="button"
                                  onClick={openCloneComposer}
                                  className="inline-flex h-7 items-center gap-1.5 rounded-lg bg-[var(--plip-surface-muted)]/75 px-2.5 text-xs font-medium text-[var(--plip-ink)] hover:bg-[var(--plip-surface-muted)] cursor-pointer transition-colors"
                                >
                                  <Plus className="size-3.5" aria-hidden="true" />
                                  <span>{translate("添加我的人声")}</span>
                                </button>
                              )}
                            </div>

                            {cloneOpen && (
                              <div className="space-y-2.5 rounded-xl bg-[var(--plip-surface-muted)]/55 p-3 text-xs">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-medium text-[var(--plip-ink)]">
                                    {translate("录制我的人声")}
                                  </span>
                                  <button
                                    type="button"
                                    aria-label={translate("取消")}
                                    onClick={closeCloneComposer}
                                    className="plip-close-button plip-press-control grid size-6 place-items-center rounded-md text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
                                  >
                                    <X className="size-3.5" aria-hidden="true" />
                                  </button>
                                </div>

                                <input
                                  type="text"
                                  value={cloneName}
                                  onChange={(event) => setCloneName(event.target.value)}
                                  placeholder={translate("音色名称（如：我的声音）")}
                                  className="plip-settings-field"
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

                                <textarea
                                  rows={3}
                                  value={clonePromptText}
                                  onChange={(event) => setClonePromptText(event.target.value)}
                                  placeholder={translate("输入与参考音频完全一致的文字内容…")}
                                  className="w-full resize-none rounded-lg bg-[var(--plip-surface)] px-2.5 py-2 text-xs leading-relaxed text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:outline-none"
                                />

                                {cloneError && (
                                  <p role="alert" className="text-[11px] text-[var(--plip-danger)]">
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
                                <textarea
                                  rows={3}
                                  value={ttsSettings.localPromptText}
                                  onChange={(event) => onUpdateTtsSettings({ localPromptText: event.target.value })}
                                  placeholder={translate("输入与参考音频完全一致的文字内容…")}
                                  className="w-full resize-none rounded-lg bg-[var(--plip-surface)] px-2.5 py-2 text-xs leading-relaxed text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:outline-none"
                                />
                              </div>
                            )}

                            <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                              {translate("朗读不同语言的书籍时，会自动选用对应语种的声音。内容仅留在本机，无需联网。")}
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
                        <div id="profile-voice-options" className="space-y-3">
                          {([
                            { label: translate("多语种通用"), voices: visibleVoices.filter((v) => v.category === 'english') },
                            { label: translate("中文音色"), voices: visibleVoices.filter((v) => v.category === 'featured') },
                            { label: translate("方言音色"), voices: visibleVoices.filter((v) => v.category === 'dialect') },
                            { label: translate("日语音色"), voices: visibleVoices.filter((v) => v.category === 'japanese') },
                            { label: translate("韩语音色"), voices: visibleVoices.filter((v) => v.category === 'korean') },
                            { label: translate("其他语种"), voices: visibleVoices.filter((v) => v.category === 'international') },
                          ]).filter((g) => g.voices.length > 0).map((group) => (
                            <div key={group.label} className="space-y-1.5">
                              <p className="px-0.5 text-[11px] font-medium text-[var(--plip-ink-soft)]">{group.label}</p>
                              <div className="grid gap-x-2.5 gap-y-1 @[720px]/page:grid-cols-2">
                                {group.voices.map((voice) => {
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
                            </div>
                          ))}
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <button type="button" aria-expanded={showAllVoices} aria-controls="profile-voice-options"
                            onClick={() => setShowAllVoices(value => !value)}
                            className="flex min-h-[1.875rem] cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-muted)]">
                            {translate(showAllVoices ? '收起音色' : '显示全部音色')}
                            <ChevronDown className={`size-3 transition-transform motion-reduce:transition-none ${showAllVoices ? 'rotate-180' : ''}`} aria-hidden="true" />
                          </button>
                        </div>
                        <p className="text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
                          {translate("朗读不同语言的书籍时，会自动选用对应语种的声音。")}
                        </p>
                      </div>
                    )}

                    <div className="border-t border-[var(--plip-border)]/70 pt-2">
                      <button
                        type="button"
                        aria-expanded={showVoicePrefs}
                        aria-controls="profile-voice-prefs"
                        onClick={() => setShowVoicePrefs((value) => !value)}
                        className="flex min-h-8 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1 text-xs text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-muted)] hover:text-[var(--plip-ink)]"
                      >
                        <span className="font-medium text-[var(--plip-ink)]">{translate("朗读设置")}</span>
                        <span className="flex items-center gap-1.5 text-[11px] text-[var(--plip-ink-muted)]">
                          <span className="tabular-nums">
                            {ttsSettings.rate.toFixed(2).replace(/0$/, '')}x
                          </span>
                          <ChevronDown
                            className={`size-3.5 transition-transform motion-reduce:transition-none ${showVoicePrefs ? 'rotate-180' : ''}`}
                            aria-hidden="true"
                          />
                        </span>
                      </button>

                      {showVoicePrefs && (
                        <div id="profile-voice-prefs" className="space-y-3 px-2 pt-2.5 pb-1">
                      <div className="max-w-[440px] space-y-1.5">
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-medium text-[var(--plip-ink)]">{translate("默认语速")}</span>
                          <div className="flex items-center gap-1.5">
                            {Math.abs(ttsSettings.rate - 1.0) >= 0.01 && (
                              <button
                                type="button"
                                onClick={() => onUpdateTtsSettings({ rate: 1.0 })}
                                className="cursor-pointer rounded-md px-1.5 py-0.5 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]"
                              >
                                {translate("恢复 1.0x")}
                              </button>
                            )}
                            <span className="font-semibold tabular-nums text-[var(--plip-ink)]">
                              {ttsSettings.rate.toFixed(2).replace(/0$/, '')}x
                            </span>
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            aria-label={translate("降低语速")}
                            disabled={ttsSettings.rate <= 0.5}
                            onClick={() => onUpdateTtsSettings({ rate: Math.max(0.5, Math.round((ttsSettings.rate - 0.05) * 100) / 100) })}
                            className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md bg-[var(--plip-surface-muted)] text-xs font-semibold text-[var(--plip-ink-soft)] transition-colors hover:text-[var(--plip-ink)] disabled:opacity-35"
                          >
                            −
                          </button>
                          <input
                            type="range"
                            min={0.5}
                            max={2.0}
                            step={0.05}
                            value={Math.min(2.0, Math.max(0.5, ttsSettings.rate))}
                            aria-label={translate("默认语速")}
                            style={{
                              '--slider-progress': `${((Math.min(2.0, Math.max(0.5, ttsSettings.rate)) - 0.5) / 1.5) * 100}%`,
                            } as React.CSSProperties}
                            onChange={(event) => onUpdateTtsSettings({ rate: Number(event.target.value) })}
                            className="plip-appearance-range min-w-0 flex-1"
                          />
                          <button
                            type="button"
                            aria-label={translate("提高语速")}
                            disabled={ttsSettings.rate >= 2.0}
                            onClick={() => onUpdateTtsSettings({ rate: Math.min(2.0, Math.round((ttsSettings.rate + 0.05) * 100) / 100) })}
                            className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-md bg-[var(--plip-surface-muted)] text-xs font-semibold text-[var(--plip-ink-soft)] transition-colors hover:text-[var(--plip-ink)] disabled:opacity-35"
                          >
                            +
                          </button>
                        </div>
                        <div className="flex items-center justify-between px-7 text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
                          {[0.5, 1.0, 1.5, 2.0].map((mark) => {
                            const active = Math.abs(ttsSettings.rate - mark) < 0.01;
                            return (
                              <button
                                key={mark}
                                type="button"
                                onClick={() => onUpdateTtsSettings({ rate: mark })}
                                className={`cursor-pointer rounded px-1 py-0.5 transition-colors ${
                                  active ? 'font-semibold text-[var(--plip-accent)]' : 'hover:text-[var(--plip-ink)]'
                                }`}
                              >
                                {mark.toFixed(1)}x
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      <div className="space-y-1.5">
                        <span className="block text-xs font-medium text-[var(--plip-ink)]">{translate("句间停顿")}</span>
                        <div className="inline-flex h-7 items-center rounded-lg bg-[var(--plip-surface-muted)] p-0.5 text-xs">
                          {([
                            { value: 0 as TtsSentencePauseMs, label: translate("紧凑") },
                            { value: 120 as TtsSentencePauseMs, label: translate("标准") },
                            { value: 300 as TtsSentencePauseMs, label: translate("舒缓") },
                          ]).map((option) => {
                            const active = (ttsSettings.sentencePauseMs ?? 0) === option.value;
                            return (
                              <button
                                key={option.value}
                                type="button"
                                aria-pressed={active}
                                onClick={() => onUpdateTtsSettings({ sentencePauseMs: option.value })}
                                className={`h-6 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                                  active
                                    ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-xs'
                                    : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                                }`}
                              >
                                {option.label}
                              </button>
                            );
                          })}
                        </div>
                      </div>

                      {!handheld && ttsSettings.engine === 'local_zipvoice' && localTtsStatus.supported && localTtsStatus.ready && (
                        <div className="space-y-1.5">
                          <span className="block text-xs font-medium text-[var(--plip-ink)]">{translate("离线语音质量")}</span>
                          <div className="inline-flex h-7 items-center rounded-lg bg-[var(--plip-surface-muted)] p-0.5 text-xs">
                            {([
                              { value: 'fast' as LocalTtsQuality, label: translate("流畅") },
                              { value: 'balanced' as LocalTtsQuality, label: translate("均衡") },
                              { value: 'high' as LocalTtsQuality, label: translate("高质") },
                            ]).map((option) => {
                              const active = (ttsSettings.localQuality ?? 'balanced') === option.value;
                              return (
                                <button
                                  key={option.value}
                                  type="button"
                                  aria-pressed={active}
                                  onClick={() => onUpdateTtsSettings({ localQuality: option.value })}
                                  className={`h-6 rounded-md px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                                    active
                                      ? 'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-xs'
                                      : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                                  }`}
                                >
                                  {option.label}
                                </button>
                              );
                            })}
                          </div>
                          <p className="text-[11px] text-[var(--plip-ink-muted)]">
                            {translate("音质越高声音越自然，但加载会稍慢、耗电略增。")}
                          </p>
                        </div>
                      )}
                        </div>
                      )}
                    </div>
                  </div>
                </SettingsModule>

                <OfflineModelsSettings speech={localTtsStatus} speechProgress={localTtsProgress}
                  translation={localMtStatus} translationProgress={localMtProgress}
                  onRemoveSpeech={onRemoveLocalTts} onRemoveTranslation={translationModelDownload.remove} />
                    </>
                  )}

                  {shownSettingsPage === 'plugins' && (
                    native && LazyPluginManagerSection ? (
                      <Suspense fallback={null}>
                        <LazyPluginManagerSection />
                      </Suspense>
                    ) : (
                      <BuiltinPluginsSection prefs={builtinPlugins} onChange={onUpdateBuiltinPlugins} />
                    )
                  )}

                  {shownSettingsPage && pluginSettingsSections.map((sectionItem) => {
                    const rendered = sectionItem.render(settingsSectionContext);
                    if (!rendered) return null;
                    return (
                      <PluginErrorBoundary
                        key={sectionItem.id}
                        pluginId={sectionItem.pluginId}
                        pluginName={sectionItem.pluginName ? translate(sectionItem.pluginName as Message) : undefined}
                        variant="section"
                        resetKey={`${shownSettingsPage}:${externalFeatureMode ? 'ext' : 'builtin'}`}
                      >
                        <Suspense fallback={null}>
                          {rendered}
                        </Suspense>
                      </PluginErrorBoundary>
                    );
                  })}
                  </div>
                </div>
              </div>
            )}</ScreenPresence>
          </div>
        )}
      </div>
    </div>
  );
});
