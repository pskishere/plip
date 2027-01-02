import type { MacUpdate } from '../../hooks/useMacUpdate';
import type { AndroidUpdate } from '../../hooks/useAndroidUpdate';
import type { ReleaseUpdateNotice } from '../../hooks/useReleaseUpdateNotice';
import type { PwaController } from '../../hooks/usePwa';
import { MacSoftwareUpdate } from './MacSoftwareUpdate';
import { AndroidSoftwareUpdate } from './AndroidSoftwareUpdate';
import { WebAppPwaCard } from './WebAppPwaCard';
import { AppVersionCard } from './AppVersionCard';
import { CloudSyncSettings } from './CloudSyncSettings';
import { TranslationOfflineResources } from './OfflineResourceList';
import type { useCloudLibrarySync } from '../../hooks/useCloudLibrarySync';
import { BuiltinPluginsSection } from './BuiltinPluginsSection';
import { SettingsModule } from './SettingsModule';
import { PluginErrorBoundary } from '../common/PluginErrorBoundary';
import { PlipLogo } from '../common/PlipLogo';
import { getOfficialWebsiteHref, handleExternalLinkClick, isStandaloneWebApp } from '../../lib/web/siteLinks';
import { NavBackButton } from '../common/NavBackButton';
import type { BuiltinPluginPrefs } from '../../core/plugins/builtinPlugins';
import { useBuiltinPlugins } from '../../core/plugins/builtinPluginsContext';
import { useSettingsSections } from '../../core/plugins/hostSlots';
import { ReadingStatsSection } from './ReadingStatsSection';
import type { SettingsChange } from '../../hooks/usePersistedSettings';
import { setLanguagePreference, useLanguageOptions, useLanguagePreference, useLocale, type LanguagePreference, type Locale, type Message, translate } from '../../lib/i18n';
import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import {
  BarChart3,
  BookOpen,
  Bot,
  Check,
  ChevronRight,
  Columns2,
  Download,
  ExternalLink,
  FileText,
  Grid2x2,
  Headphones,
  Layers,
  Loader2,
  Moon,
  Palette,
  Settings2,
  Sparkles,
  Sun,
  Type,
  type IconComponent,
} from '../icons/IconfontIcons';
import {
  probeDownloadRoute,
  setDownloadRoute,
  useDownloadRoute,
  type DownloadRoute,
  type RouteProbeSummary,
} from '../../lib/downloadRoute';
import type {
  AiSettings,
  Annotation,
  BookMeta,
  DailyReadingStats,
  EdgeTtsStatus,
  EdgeVoiceLang,
  LocalTtsModelVariant,
  LocalTtsProgress,
  LocalTtsStatus,
  TtsSettings,
} from '../../types/book';
import {
  ACCENT_COLORS,
  SHELL_AURAS,
  SHELL_LAYOUTS,
  SHELL_PALETTES,
  type AccentColor,
  type ShellAura,
  type ShellLayout,
  type ShellPalette,
} from '../../types/book';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { isExternalFeaturePluginsMode } from '../../lib/native/featurePluginRuntime';
import { speechModelDownload, translationModelDownload } from '../../hooks/useOfflineModelDownload';
import { isIosDevice } from '../../lib/iosKeyboard';
import { cancelIosBackGesture } from '../../hooks/useIosBackGesture';
import { triggerHaptic } from '../../lib/native/haptics';
import { isAndroidRuntime } from '../../lib/native/tauriBridge';
import { isHandheldDevice } from '../../lib/mobilePerf';
import { READING_STATS_ENABLED } from '../../lib/distribution';
import { SegmentedControl } from '../common/SegmentedControl';
import { SelectMenu } from '../common/SelectMenu';
import { Switch } from '../common/Switch';
import { ScreenPresence } from '../common/MotionPresence';
import type { BookConversionSupport } from '../../lib/native/bookConversion';
import { normalizeTranslationEngine, translationLanguages, type DefaultTranslationPreferences, type TranslationLanguage } from '../../lib/ai/bookTranslation';
import { getDefaultTranslationPreferences, saveDefaultTranslationPreferences } from '../../lib/storage/db';
import { missingChatField } from '../../lib/ai/modelSettings';

interface ProfileStatsViewProps {
  macUpdate: MacUpdate;
  androidUpdate: AndroidUpdate;
  releaseNotice: ReleaseUpdateNotice;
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
  onRemoveLocalTts: (variant?: LocalTtsModelVariant) => Promise<void>;
  onImportLocalVoicePrompt: () => Promise<void>;
  onPreviewLocalVoice: (voiceId: string, lang?: 'zh' | 'en' | 'ja' | 'ko') => void;
  importSupport?: BookConversionSupport;
  onUpdateBuiltinPlugins: (patch: Partial<BuiltinPluginPrefs>) => void;
  /** Opens a desktop task's book on its saved reading page. */
  onOpenBook?: (book: BookMeta) => void;
  /** Reloads library state after a local backup restore. */
  onLibraryRestored?: () => void;
  /** The app accent, shown as swatches on the settings index. */
  accent: AccentColor;
  appearance: 'light' | 'dark';
  onAppearanceChange: (appearance: 'light' | 'dark') => void;
  onAccentChange: (accent: AccentColor) => void;
  shellPalette: ShellPalette;
  shellAura: ShellAura;
  shellLayout: ShellLayout;
  onShellPaletteChange: (palette: ShellPalette) => void;
  onShellAuraChange: (aura: ShellAura) => void;
  onShellLayoutChange: (layout: ShellLayout) => void;
  /** Reports active settings subpage so iOS swipe-back & Android back can pop it. */
  onSettingsSubpageChange?: (page: string | null) => void;
  /** Exposes a back action that pops the active settings subpage back to the index. */
  closeSettingsSubpageRef?: MutableRefObject<(() => void) | null>;
}


const LazyDesktopTasksAndOfflineSection = lazy(() =>
  import('./DesktopTasksAndOfflineSection').then((mod) => ({ default: mod.DesktopTasksAndOfflineSection })),
);
let agentSettingsModulePromise: Promise<typeof import('./AgentSettingsFields')> | null = null;
const loadAgentSettingsModule = () => (agentSettingsModulePromise ??= import('./AgentSettingsFields'));
const LazyAgentSettingsFields = lazy(() =>
  loadAgentSettingsModule().then((mod) => ({ default: mod.AgentSettingsFields })),
);
const LazyWebSearchSettings = lazy(() =>
  loadAgentSettingsModule().then((mod) => ({ default: mod.WebSearchSettings })),
);
const LazyExternalAiSettings = lazy(() =>
  loadAgentSettingsModule().then((mod) => ({ default: mod.ExternalAiSettings })),
);
const LazyVoiceSettingsSection = lazy(() =>
  import('./VoiceSettingsSection').then((mod) => ({ default: mod.VoiceSettingsSection })),
);
const LazyOfflineAudiobookPacksCard = lazy(() =>
  import('./OfflineAudiobookPacksCard').then((mod) => ({ default: mod.OfflineAudiobookPacksCard })),
);

const LazyPluginManagerSection =
  import.meta.env.MODE === 'app-store'
    ? null
    : lazy(() =>
        import('./PluginManagerSection').then((mod) => ({ default: mod.PluginManagerSection })),
      );

function swatchCheckColor(hex: string): '#151515' | '#fff' {
  const value = parseInt(hex.slice(1), 16);
  const luminance =
    (((value >> 16) & 255) * 0.2126 + ((value >> 8) & 255) * 0.7152 + (value & 255) * 0.0722) / 255;
  return luminance > 0.62 ? '#151515' : '#fff';
}

const ACCENT_COLOR_SWATCHES = ACCENT_COLORS.map((color) => ({
  ...color,
  lightCheckColor: swatchCheckColor(color.light),
  darkCheckColor: swatchCheckColor(color.dark),
}));

const ReadingTranslationSettingsModule = memo(function ReadingTranslationSettingsModule({
  aiSettings,
  handheld,
  cloudSignedIn,
  locale,
}: {
  aiSettings: AiSettings;
  handheld: boolean;
  cloudSignedIn: boolean;
  locale: Locale;
}) {
  const [translationPrefs, setTranslationPrefs] = useState<DefaultTranslationPreferences>({
    language: 'auto',
    autoShow: false,
    engine: 'llm',
  });
  const [translationPrefsReady, setTranslationPrefsReady] = useState(false);
  const { status: localMtStatus, progress: localMtProgress, error: localMtError } = translationModelDownload.useDownloadStatus();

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

  const canConfigureOfflineTranslation = !handheld || cloudSignedIn;
  const shownTranslationEngine = !canConfigureOfflineTranslation && translationPrefs.engine && translationPrefs.engine !== 'llm'
    ? 'llm'
    : (translationPrefs.engine ?? 'llm');

  return (
    <SettingsModule
      icon={FileText}
      label={translate("阅读翻译")}
      titleId="profile-translation-title"
    >
      <div className="space-y-2">
        <div className="plip-set-row">
          <span className="plip-set-subhead">{translate("翻译方式")}</span>
          {!canConfigureOfflineTranslation ? (
            <span className="ml-auto text-[12px] font-medium text-[var(--plip-ink-muted)]">
              {translate("在线 AI")}
            </span>
          ) : (
            <SegmentedControl<'llm' | 'hy_mt' | 'local'>
              ariaLabel={translate("翻译方式")}
              value={shownTranslationEngine}
              onChange={(engine) => updateTranslationPrefs({ engine })}
              className="ml-auto shrink-0"
              options={[
                { value: 'llm', label: translate("在线 AI"), disabled: !translationPrefsReady },
                ...((localMtStatus?.supported || cloudSignedIn)
                  ? [{ value: 'hy_mt' as const, label: translate("离线高精度"), disabled: !translationPrefsReady }]
                  : []),
                { value: 'local', label: translate("本地离线"), disabled: !translationPrefsReady },
              ]}
            />
          )}
        </div>
        <div className="plip-set-row" data-nowrap="true">
          <span className="plip-set-subhead">{translate("目标语言")}</span>
          <SelectMenu<'auto' | TranslationLanguage>
            id="default-translation-language"
            label={translate("目标语言")}
            chevronDirection="right"
            disabled={!translationPrefsReady}
            value={translationPrefs.language}
            onChange={(language) => updateTranslationPrefs({ language })}
            options={translationTargetOptions}
            className="plip-settings-language ml-auto -mr-2 max-w-[60%] !px-2 text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
          />
        </div>
        <label className="plip-set-row cursor-pointer select-none" data-nowrap="true">
          <span className="plip-set-subhead">{translate("自动边读边译")}</span>
          <Switch
            disabled={!translationPrefsReady}
            checked={translationPrefs.autoShow}
            onCheckedChange={(autoShow) => updateTranslationPrefs({ autoShow })}
          />
        </label>
        {!handheld && translationPrefs.engine === 'hy_mt' && localMtStatus?.supported && !localMtStatus.ready && (
          <div className="plip-set-inset-box mt-1 space-y-2.5 p-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="font-medium text-[var(--plip-ink)]">
                  {translate("离线高精度翻译")}
                </p>
                <p className="text-[11.5px] leading-relaxed text-[var(--plip-ink-soft)]">
                  {localMtProgress?.message || translate("需下载约 1.35 GB 模型，完成后可离线翻译。")}
                </p>
              </div>
              <button
                type="button"
                disabled={localMtStatus.installing}
                onClick={() => void translationModelDownload.install().catch(() => {})}
                data-variant="primary"
                data-size="sm"
                className="plip-btn plip-press-control plip-nav-hit relative"
              >
                {localMtStatus.installing ? translate("正在下载…") : translate("下载离线翻译")}
              </button>
            </div>
            {localMtProgress && (
              <div className="flex items-center gap-2.5">
                <div className="plip-set-prog flex-1">
                  <div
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
        <TranslationOfflineResources
          translation={localMtStatus}
          translationProgress={localMtProgress}
          showingInstallCard={!handheld && translationPrefs.engine === 'hy_mt' && Boolean(localMtStatus?.supported) && !localMtStatus?.ready}
          onRemoveTranslation={translationModelDownload.remove}
        />
      </div>
    </SettingsModule>
  );
});

type SettingsPage = 'tasks' | 'ai' | 'voice' | 'library' | 'plugins';

const SETTINGS_PAGES: { id: SettingsPage; icon: IconComponent; label: Message }[] = [
  { id: 'tasks', icon: Layers, label: '任务管理' },
  { id: 'ai', icon: Bot, label: 'AI 与翻译' },
  { id: 'voice', icon: Headphones, label: '语音朗读' },
  { id: 'library', icon: BookOpen, label: '知识库' },
  { id: 'plugins', icon: Grid2x2, label: '插件' },
];

function syncScrolledPair(
  header: HTMLElement | null,
  viewport: HTMLElement | null,
  scrolled: boolean,
) {
  if (header) {
    if (scrolled) {
      if (header.dataset.scrolled !== 'true') header.dataset.scrolled = 'true';
    } else if (header.dataset.scrolled !== undefined) {
      delete header.dataset.scrolled;
    }
  }
  if (viewport) {
    if (scrolled) {
      if (viewport.dataset.scrolled !== 'true') viewport.dataset.scrolled = 'true';
    } else if (viewport.dataset.scrolled !== undefined) {
      delete viewport.dataset.scrolled;
    }
  }
}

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
  releaseNotice,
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
  onLibraryRestored,
  accent,
  appearance,
  onAppearanceChange,
  onAccentChange,
  shellPalette,
  shellAura,
  shellLayout,
  onShellPaletteChange,
  onShellAuraChange,
  onShellLayoutChange,
  onSettingsSubpageChange,
  closeSettingsSubpageRef,
}: ProfileStatsViewProps) {
  const { prefs: builtinPlugins, isPluginEnabled } = useBuiltinPlugins();
  const externalFeatureMode = isExternalFeaturePluginsMode();
  const section = READING_STATS_ENABLED ? requestedSection : 'settings';
  const locale = useLocale();
  const languagePreference = useLanguagePreference();
  const availableLanguages = useLanguageOptions();
  const downloadRoute = useDownloadRoute();
  const [routeProbe, setRouteProbe] = useState<RouteProbeSummary | null>(null);
  const [probingRoute, setProbingRoute] = useState(false);
  const downloadRouteOptions = useMemo(
    () => [
      { value: 'auto' as const, label: translate('自动') },
      { value: 'cn' as const, label: translate('国内镜像优先') },
      { value: 'official' as const, label: translate('官方直连优先') },
    ],
    [locale],
  );
  const handleProbeDownloadRoute = async () => {
    if (probingRoute) return;
    setProbingRoute(true);
    try {
      const result = await probeDownloadRoute(true);
      setRouteProbe(result);
    } finally {
      setProbingRoute(false);
    }
  };
  const native = isTauriApp();
  const iosDevice = isIosDevice();
  const mobileBackNative = native && (iosDevice || isAndroidRuntime());
  // Each navigation layer owns its own top safe inset so pushed subpages cover y=0 seamlessly.
  const pageTopInset = 'plip-safe-top';
  const handheld = isHandheldDevice();
  const translationAllowed = true;
  const audiobookAllowed = true;
  const cloudSignedIn = Boolean(cloudSync.connected);
  const effectiveDark =
    appearance === 'dark'
    || ((appearance as string) === 'system'
      && ((typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark')
        || (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches)));
  const visibleSettingsPages = SETTINGS_PAGES.filter(
    (page) => (page.id !== 'tasks' || cloudSignedIn) && (page.id !== 'library' || builtinPlugins.ai),
  );
  const retainStats = READING_STATS_ENABLED && mobileBackNative && section === 'settings';
  const [statsMounted, setStatsMounted] = useState(() => section === 'stats');
  useEffect(() => {
    if (section === 'stats') {
      if (!statsMounted) setStatsMounted(true);
      return;
    }
    if (!retainStats || statsMounted) return;
    const win = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout?: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (typeof win.requestIdleCallback === 'function') {
      const idleId = win.requestIdleCallback(() => setStatsMounted(true), { timeout: 600 });
      return () => win.cancelIdleCallback?.(idleId);
    }
    const timer = window.setTimeout(() => setStatsMounted(true), 320);
    return () => window.clearTimeout(timer);
  }, [retainStats, section, statsMounted]);
  const chatModuleRef = useRef<HTMLElement>(null);
  const [settingsPage, setSettingsPage] = useState<SettingsPage | null>(() => readSettingsPageFromHash());
  const statsHeaderRef = useRef<HTMLElement>(null);
  const statsViewportRef = useRef<HTMLDivElement>(null);
  const settingsIndexHeaderRef = useRef<HTMLElement>(null);
  const settingsIndexViewportRef = useRef<HTMLDivElement>(null);
  const settingsSubpageHeaderRef = useRef<HTMLElement>(null);
  const settingsSubpageViewportRef = useRef<HTMLDivElement>(null);
  const shownSettingsPage =
    (settingsPage === 'tasks' && !cloudSignedIn)
    || (settingsPage === 'library' && !builtinPlugins.ai)
      ? null
      : settingsPage;
  const retainSettingsIndex = mobileBackNative && section === 'settings' && shownSettingsPage !== null;
  const openBookById = useMemo(
    () => (onOpenBook
      ? (bookId: string) => {
          const book = books.find((item) => item.id === bookId);
          if (book) onOpenBook(book);
        }
      : undefined),
    [books, onOpenBook],
  );

  const openSettingsPage = (page: SettingsPage | null) => {
    if (page === null) cancelIosBackGesture();
    setSettingsPage(page);
    if (typeof window !== 'undefined') {
      const hash = page ? `#/profile/settings/${page}` : '#/profile/settings';
      if (window.location.hash !== hash) window.history.pushState(null, '', hash);
    }
  };

  useEffect(() => {
    if (shownSettingsPage === 'voice' && isTauriApp()) {
      void speechModelDownload.refresh();
    }
  }, [shownSettingsPage]);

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

  const sectionSwitcher = (shownSection: 'stats' | 'settings', desktopOnly = false) => READING_STATS_ENABLED ? (
    <SegmentedControl<'stats' | 'settings'>
      ariaLabel={translate("我的")}
      value={shownSection}
      onChange={(next) => {
        if (next === 'settings') openSettingsPage(null);
        onSectionChange(next);
      }}
      className={`ms-auto ${desktopOnly ? 'hidden page-desktop:inline-flex' : 'inline-flex'}`}
      itemClassName="font-semibold @[520px]/page:px-3"
      options={[
        {
          value: 'stats',
          label: (
            <>
              <BarChart3 className="size-3 page-desktop:size-3.5" aria-hidden="true" />
              <span>{translate("阅读统计")}</span>
            </>
          ),
        },
        {
          value: 'settings',
          label: (
            <>
              <Settings2 className="size-3 page-desktop:size-3.5" aria-hidden="true" />
              <span>{translate("设置")}</span>
            </>
          ),
        },
      ]}
    />
  ) : null;

  return (
    <div className="plip-aura-surface flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]">
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {READING_STATS_ENABLED && (section === 'stats' || retainStats) && (
          <div
            key="stats"
            data-ios-back-reveal={retainStats ? '' : undefined}
            inert={retainStats}
            className={`${pageTopInset} plip-underlay-stage plip-aura-surface flex min-h-0 flex-col overflow-hidden bg-[var(--plip-surface)] ${
              retainStats ? 'plip-ios-back-retained plip-underlay-parked absolute inset-0' : 'flex-1'
            }`}
          >
            <header
              ref={statsHeaderRef}
              data-tauri-drag-region="deep"
              className="plip-sticky-header plip-page-gutter relative z-10 shrink-0 select-none pt-0.5 pb-2 page-desktop:pt-3 page-desktop:pb-2.5"
            >
              <div className="flex min-h-8 page-desktop:min-h-[var(--plip-control-h-lg)] items-center gap-2">
                <h1 className="text-[16px] pointer-coarse:text-[17px] leading-6 font-semibold tracking-[-0.015em] text-[var(--plip-ink)]">
                  {translate("我的")}
                </h1>
                {sectionSwitcher('stats')}
              </div>
            </header>
            <div ref={statsViewportRef} className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col">
            <div
              onScroll={(event) => {
                syncScrolledPair(statsHeaderRef.current, statsViewportRef.current, event.currentTarget.scrollTop > 4);
              }}
              className="plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-2.5 @[820px]/page:pt-4"
            >
              {(section === 'stats' || statsMounted) && (
                <ReadingStatsSection
                  books={books}
                  annotations={annotations}
                  dailyStats={dailyStats}
                  notesEnabled={builtinPlugins.notes}
                  locale={locale}
                />
              )}
            </div>
            </div>
          </div>
        )}
        {section === 'settings' && (
          <div
            key="settings"
            data-ios-back-screen={retainStats ? '' : undefined}
            className={`${retainStats ? 'plip-motion-screen relative z-10' : 'relative'} plip-settings-module plip-settings-stage plip-aura-surface flex min-h-0 flex-1 flex-col overflow-hidden`}
          >
            <div
              key="settings-index"
              data-ios-back-reveal={retainSettingsIndex ? '' : undefined}
              inert={shownSettingsPage !== null}
              className={`${pageTopInset} plip-settings-stage plip-settings-index plip-aura-surface flex min-h-0 flex-1 flex-col overflow-hidden ${
                shownSettingsPage !== null ? 'plip-underlay-parked' : ''
              }`}
            >
                <header
                  ref={settingsIndexHeaderRef}
                  data-tauri-drag-region="deep"
                  className="plip-sticky-header plip-page-gutter relative z-10 shrink-0 select-none pt-0.5 pb-2 page-desktop:pt-3 page-desktop:pb-2.5"
                >
                  <div className="flex min-h-8 page-desktop:min-h-[var(--plip-control-h-lg)] items-center gap-2">
                    <h1 className="text-[16px] pointer-coarse:text-[17px] leading-6 font-semibold tracking-[-0.015em] text-[var(--plip-ink)]">
                      {translate(READING_STATS_ENABLED ? "我的" : "设置")}
                    </h1>
                    {sectionSwitcher('settings')}
                  </div>
                </header>
                <div ref={settingsIndexViewportRef} className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col">
                <div
                  data-keyboard-scroll=""
                  onScroll={(event) => {
                    syncScrolledPair(settingsIndexHeaderRef.current, settingsIndexViewportRef.current, event.currentTarget.scrollTop > 4);
                  }}
                  className="plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain"
                >
                  <div className="plip-profile-settings">
                    <section aria-label={translate("设置")}>
                      <div className="plip-settings-card py-1">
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
                        {!iosDevice && (
                          <div className="plip-settings-row plip-settings-row-accent hidden sm:flex">
                            <Columns2 className="plip-settings-row-icon" aria-hidden="true" />
                            <span id="profile-shell-layout-label" className="plip-settings-row-label">{translate("空间布局")}</span>
                            <SegmentedControl<ShellLayout>
                              ariaLabel={translate("空间布局")}
                              size="md"
                              value={shellLayout}
                              onChange={onShellLayoutChange}
                              className="ml-auto shrink-0"
                              options={SHELL_LAYOUTS.map((option) => ({
                                value: option.id,
                                label: translate(option.label),
                              }))}
                            />
                          </div>
                        )}
                        <div className="plip-settings-row">
                          {appearance === 'dark'
                            ? <Moon className="plip-settings-row-icon" aria-hidden="true" />
                            : <Sun className="plip-settings-row-icon" aria-hidden="true" />}
                          <span id="profile-appearance-label" className="plip-settings-row-label">{translate("外观")}</span>
                          <SegmentedControl<'light' | 'dark'>
                            ariaLabel={translate("外观")}
                            size="md"
                            value={appearance}
                            onChange={onAppearanceChange}
                            className="ml-auto shrink-0"
                            options={[
                              { value: 'light', label: translate("浅色") },
                              { value: 'dark', label: translate("深色") },
                            ]}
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
                            {ACCENT_COLOR_SWATCHES.map((color) => {
                              const selected = accent === color.id;
                              const fill = effectiveDark ? color.dark : color.light;
                              const checkColor = effectiveDark ? color.darkCheckColor : color.lightCheckColor;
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
                                  className="grid size-5 cursor-pointer place-items-center rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)]"
                                  style={{ background: fill }}
                                >
                                  {selected && <Check className="size-3" style={{ color: checkColor }} />}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                        <div className="plip-settings-row plip-settings-row-accent">
                          <Layers className="plip-settings-row-icon" aria-hidden="true" />
                          <span id="profile-shell-palette-label" className="plip-settings-row-label">{translate("界面色系")}</span>
                          <SegmentedControl<ShellPalette>
                            ariaLabel={translate("界面色系")}
                            size="md"
                            value={shellPalette}
                            onChange={onShellPaletteChange}
                            className="ml-auto shrink-0"
                            options={SHELL_PALETTES.map((option) => ({
                              value: option.id,
                              label: translate(option.label),
                            }))}
                          />
                        </div>
                        <div className="plip-settings-row plip-settings-row-accent">
                          <Sparkles className="plip-settings-row-icon" aria-hidden="true" />
                          <span id="profile-shell-aura-label" className="plip-settings-row-label">{translate("背景柔光")}</span>
                          <SegmentedControl<ShellAura>
                            ariaLabel={translate("背景柔光")}
                            size="md"
                            value={shellAura}
                            onChange={onShellAuraChange}
                            className="ml-auto shrink-0"
                            options={SHELL_AURAS.map((option) => ({
                              value: option.id,
                              label: translate(option.label),
                            }))}
                          />
                        </div>
                      </div>
                    </section>
                    <CloudSyncSettings
                      cloudSync={cloudSync}
                      onToast={onToast}
                      onLibraryRestored={onLibraryRestored}
                    />
                    <nav aria-label={translate('设置')} className="plip-settings-grouped-list flex flex-col py-1">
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
                            className="plip-settings-nav-row flex w-full cursor-pointer items-center text-left transition-opacity focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--plip-accent)]"
                          >
                            <PageIcon className="plip-settings-row-icon shrink-0" aria-hidden="true" />
                            <span className="plip-settings-row-label min-w-0 flex-1">{translate(page.label)}</span>
                            <ChevronRight className="size-4 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                          </button>
                        );
                      })}
                    </nav>
                    <section
                      aria-labelledby="profile-download-route-label"
                      className="plip-settings-card py-3 pointer-coarse:py-3.5"
                    >
                      <div className="plip-settings-row-route">
                        <div className="plip-settings-row-route-head">
                          <Download className="plip-settings-row-icon shrink-0" aria-hidden="true" />
                          <span id="profile-download-route-label" className="plip-settings-row-label shrink-0 whitespace-nowrap">
                            {translate('下载线路')}
                          </span>
                        </div>
                        <div className="plip-settings-row-route-controls">
                          <SelectMenu<DownloadRoute>
                            id="download-route"
                            label={translate('下载线路')}
                            size="md"
                            value={downloadRoute}
                            onChange={(next) => {
                              triggerHaptic('selection');
                              setDownloadRoute(next);
                              setRouteProbe(null);
                            }}
                            options={downloadRouteOptions}
                            className="plip-settings-route-select"
                          />
                          <button
                            type="button"
                            disabled={probingRoute}
                            title={translate('检测线路')}
                            aria-live="polite"
                            onClick={() => {
                              triggerHaptic('selection');
                              void handleProbeDownloadRoute();
                            }}
                            data-variant="soft"
                            data-size="md"
                            className="plip-btn plip-press-control plip-nav-hit relative whitespace-nowrap tabular-nums"
                          >
                            {probingRoute
                              ? translate('检测中…')
                              : routeProbe
                                ? (routeProbe.effective === 'cn'
                                  ? (routeProbe.domesticMs !== null
                                    ? translate('国内镜像 {ms} ms', { ms: routeProbe.domesticMs })
                                    : translate('国内镜像'))
                                  : (routeProbe.officialMs !== null
                                    ? translate('官方直连 {ms} ms', { ms: routeProbe.officialMs })
                                    : translate('官方直连')))
                                : translate('检测线路')}
                          </button>
                        </div>
                      </div>
                    </section>
                    <div className="plip-settings-card py-1">
                      {macUpdate.canUpdate && <MacSoftwareUpdate update={macUpdate} embedded />}
                      {androidUpdate.info?.canUpdate && <AndroidSoftwareUpdate update={androidUpdate} embedded />}
                      {pwa && <WebAppPwaCard pwa={pwa} embedded />}
                      {macUpdate.resolved && androidUpdate.resolved && !macUpdate.canUpdate && !androidUpdate.info?.canUpdate && !pwa?.supported && (
                        <AppVersionCard update={releaseNotice} embedded />
                      )}
                      {(() => {
                        const websiteHref = getOfficialWebsiteHref();
                        const openInNewTab = isTauriApp() || isStandaloneWebApp() || websiteHref.startsWith('http');
                        return (
                          <a
                            href={websiteHref}
                            target={openInNewTab ? '_blank' : undefined}
                            rel={openInNewTab ? 'noopener noreferrer' : undefined}
                            onClick={(event) => handleExternalLinkClick(event, websiteHref)}
                            className="flex min-h-[2.625rem] pointer-coarse:min-h-[3.125rem] min-w-0 items-center gap-[var(--plip-settings-column-gap)] py-2 text-left transition-opacity hover:opacity-85 active:opacity-75 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-[var(--plip-accent)]"
                          >
                            <span className="grid w-[var(--plip-settings-icon-size)] shrink-0 place-items-center">
                              <PlipLogo size={18} className="shrink-0 drop-shadow-xs" />
                            </span>
                            <span className="plip-settings-row-label min-w-0 flex-1">{translate('Plip 官网')}</span>
                            <ExternalLink className="size-4 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                          </a>
                        );
                      })()}
                    </div>
                  </div>
                </div>
                </div>
            </div>

            <ScreenPresence>{shownSettingsPage !== null && (
              <div
                key={`settings-${shownSettingsPage}`}
                data-opaque-subpage="true"
                data-ios-back-screen={retainSettingsIndex ? '' : undefined}
                className={`absolute inset-0 z-10 ${pageTopInset} plip-settings-stage flex min-h-0 flex-col overflow-hidden`}
              >
                <header
                  ref={settingsSubpageHeaderRef}
                  data-tauri-drag-region="deep"
                  className="plip-nav-bar plip-page-gutter shrink-0 select-none page-desktop:pt-3 page-desktop:pb-2.5"
                >
                  <div className="flex h-11 items-center gap-2 page-desktop:h-auto page-desktop:min-h-[var(--plip-control-h-lg)] page-desktop:gap-2">
                    <div className="flex shrink-0 items-center gap-2">
                      <NavBackButton
                        onClick={() => openSettingsPage(null)}
                        label={translate('返回设置')}
                        desktopLabel={translate('设置')}
                      />
                      <span aria-hidden="true" className="plip-breadcrumb-slash hidden page-desktop:inline">/</span>
                    </div>
                    <h1 className="min-w-0 flex-1 truncate text-[16px] pointer-coarse:text-[17px] leading-6 font-semibold tracking-[-0.015em] text-[var(--plip-ink)]">
                      {translate(SETTINGS_PAGES.find((page) => page.id === shownSettingsPage)!.label)}
                    </h1>
                    {READING_STATS_ENABLED && sectionSwitcher('settings', true)}
                  </div>
                </header>
                <div ref={settingsSubpageViewportRef} className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col">
                <div
                  data-keyboard-scroll=""
                  onScroll={(event) => {
                    syncScrolledPair(settingsSubpageHeaderRef.current, settingsSubpageViewportRef.current, event.currentTarget.scrollTop > 4);
                  }}
                  className="plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-1"
                >
                  <div className="plip-profile-settings">
                  {shownSettingsPage === 'tasks' && cloudSignedIn && (
                    <Suspense fallback={null}>
                      <LazyDesktopTasksAndOfflineSection
                        cloudConnected={cloudSignedIn}
                        onOpenBook={openBookById}
                      />
                    </Suspense>
                  )}

                  {shownSettingsPage === 'ai' && (
                    <Suspense fallback={null}>
                      <LazyAgentSettingsFields
                        asModule
                        defaultExpanded={requestedAiPanel === 'chat'}
                        moduleRef={chatModuleRef}
                        settings={aiSettings}
                        onChange={onUpdateAiSettings}
                      />

                      <LazyWebSearchSettings settings={aiSettings} onChange={onUpdateAiSettings} />

                      {translationAllowed && (
                        <ReadingTranslationSettingsModule
                          aiSettings={aiSettings}
                          handheld={handheld}
                          cloudSignedIn={cloudSignedIn}
                          locale={locale}
                        />
                      )}

                      {native && !handheld && (
                        <LazyExternalAiSettings asModule />
                      )}
                    </Suspense>
                  )}

                  {shownSettingsPage === 'voice' && audiobookAllowed && (
                    <Suspense fallback={null}>
                      <LazyVoiceSettingsSection
                        handheld={handheld}
                        cloudConnected={cloudSignedIn}
                        ttsSettings={ttsSettings}
                        edgeStatus={edgeStatus}
                        localTtsStatus={localTtsStatus}
                        localTtsProgress={localTtsProgress}
                        localTtsError={localTtsError}
                        onUpdateTtsSettings={onUpdateTtsSettings}
                        onPreviewEdgeVoice={onPreviewEdgeVoice}
                        onInstallLocalTts={onInstallLocalTts}
                        onRemoveLocalTts={onRemoveLocalTts}
                        onImportLocalVoicePrompt={onImportLocalVoicePrompt}
                        onPreviewLocalVoice={onPreviewLocalVoice}
                      />

                      <LazyOfflineAudiobookPacksCard cloudConnected={cloudSignedIn} />
                    </Suspense>
                  )}

                  {shownSettingsPage === 'plugins' && (
                    <>
                      {!externalFeatureMode && (
                        <BuiltinPluginsSection prefs={builtinPlugins} onChange={onUpdateBuiltinPlugins} />
                      )}
                      {LazyPluginManagerSection && (
                        <Suspense
                          fallback={
                            <div role="status" aria-label={translate('正在加载…')} className="flex items-center justify-center py-8 text-[var(--plip-ink-muted)]">
                              <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                            </div>
                          }
                        >
                          <LazyPluginManagerSection onToast={onToast} />
                        </Suspense>
                      )}
                    </>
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
                        <Suspense
                          fallback={
                            <div role="status" aria-label={translate('正在加载…')} className="flex items-center justify-center py-8 text-[var(--plip-ink-muted)]">
                              <Loader2 className="size-4 motion-safe:animate-spin" aria-hidden="true" />
                            </div>
                          }
                        >
                          {rendered}
                        </Suspense>
                      </PluginErrorBoundary>
                    );
                  })}
                  </div>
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
