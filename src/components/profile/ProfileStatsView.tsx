import type { MacUpdate } from '../../hooks/useMacUpdate';
import { MacSoftwareUpdate } from './MacSoftwareUpdate';
import { AppleAccountSettings } from './AppleAccountSettings';
import type { useAppleAccount } from '../../hooks/useAppleAccount';
import type { useCloudLibrarySync } from '../../hooks/useCloudLibrarySync';
import { AgentSettingsFields, ExternalAiSettings } from './AgentSettingsFields';
import { KnowledgeBaseSettings } from './KnowledgeBaseSettings';
import { SettingsModule } from './SettingsModule';
import type { SettingsChange } from '../../hooks/usePersistedSettings';
import { ProviderLogo } from '../icons/ProviderLogo';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import { formatDate, languageOptions, localizeLabel, setLanguagePreference, useLanguagePreference, useLocale, type LanguagePreference, translate } from '../../lib/i18n';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  BarChart3,
  BookOpen,
  Calendar,
  Check,
  ChevronDown,
  Clock,
  Database,
  ExternalLink,
  Flame,
  Headphones,
  MessageSquare,
  RefreshCw,
  Sliders,
  Type,
  Volume2,
} from '../icons/IconfontIcons';
import type {
  AiSettings,
  Annotation,
  BookMeta,
  DailyReadingStats,
  EdgeTtsStatus,
  TtsSettings,
} from '../../types/book';
import { EDGE_NEURAL_VOICES } from '../../lib/audio/edgeVoices';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { cloudProviders } from '../../lib/cloudProviders';
import { isIosDevice } from '../../lib/iosKeyboard';
import {
  downloadWebDavFile,
  listWebDavFiles,
  normalizeWebDavConfig,
  savedWebDavEndpoint,
  setWebDavSession,
  webDavSession,
  type WebDavFile,
} from '../../lib/native/webdav';
import { formatDuration, formatFileSize, getLocalDateKey } from '../../lib/utils';
import { SelectMenu } from '../common/SelectMenu';
import { bookImportProblem, type BookConversionSupport } from '../../lib/native/bookConversion';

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
  onUpdateTtsSettings: (patch: Partial<TtsSettings>) => void;
  onUpdateAiSettings: (change: SettingsChange<AiSettings>) => void;
  onPreviewEdgeVoice: (voiceId: string, lang: 'zh' | 'en') => void;
  importSupport?: BookConversionSupport;
  onImportCloudBook: (file: File) => Promise<void>;
}


function heatColor(level: number) {
  return `color-mix(in srgb, var(--plip-accent) ${level * 25}%, var(--plip-stat-empty))`;
}

export function ProfileStatsView({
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
  onUpdateTtsSettings,
  onUpdateAiSettings,
  onPreviewEdgeVoice,
  importSupport,
  onImportCloudBook,
}: ProfileStatsViewProps) {
  const signedIn = Boolean(appleAccount.status.readingStatsKey);
  const section = signedIn ? requestedSection : 'settings';
  const locale = useLocale();
  const languagePreference = useLanguagePreference();
  const [showAllVoices, setShowAllVoices] = useState(false);
  const visibleVoices = showAllVoices ? EDGE_NEURAL_VOICES : EDGE_NEURAL_VOICES.filter(
    (voice, index) => index < 4 || voice.id === ttsSettings.edgeVoice,
  );

  // WebDAV import state
  const native = isTauriApp();
  const retainStats = native && isIosDevice() && signedIn && section === 'settings';
  const [connection, setConnection] = useState(webDavSession);
  const [endpoint, setEndpoint] = useState(savedWebDavEndpoint);
  const chatModuleRef = useRef<HTMLElement>(null);
  const knowledgeModuleRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!requestedAiPanel || section !== 'settings') return;
    const module = (requestedAiPanel === 'chat' ? chatModuleRef : knowledgeModuleRef).current;
    module?.scrollIntoView({ block: 'start' });
    module?.focus({ preventScroll: true });
  }, [requestedAiPanel, section]);
  const [cloudFiles, setCloudFiles] = useState<WebDavFile[] | null>(null);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [cloudNotice, setCloudNotice] = useState<{ text: string; error?: boolean } | null>(null);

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

  async function runCloudTask(waiting: string, action: () => Promise<string | void>) {
    setCloudBusy(true);
    setCloudNotice({ text: waiting });
    try {
      const text = await action();
      setCloudNotice(text ? { text } : null);
    } catch (err) {
      setCloudNotice({ text: localizeNativeError(err), error: true });
    } finally {
      setCloudBusy(false);
    }
  }

  function handleConnectWebDav(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    void runCloudTask(translate("正在连接 WebDAV 云盘…"), async () => {
      const config = normalizeWebDavConfig({
        ...endpoint,
        password: String(fields.get('password') ?? ''),
      });
      const listing = await listWebDavFiles(config);
      setWebDavSession(config);
      setConnection(config);
      setEndpoint({ url: config.url, username: config.username });
      setCloudFiles(listing);
      return translate("WebDAV 云盘已连接。");
    });
  }

  function handleRefreshCloud() {
    if (!connection) return;
    void runCloudTask(translate("正在读取云盘目录…"), async () => {
      setCloudFiles(await listWebDavFiles(connection));
    });
  }

  function handleImportCloudFile(file: WebDavFile) {
    if (!connection) return;
    void runCloudTask(translate("正在下载电子书…"), async () => {
      const issue = bookImportProblem(file.name, importSupport);
      if (issue) throw new Error(issue);
      const downloaded = await downloadWebDavFile(connection, file);
      await onImportCloudBook(downloaded);
      return translate("《{name}》已导入书架。", { name: file.name });
    });
  }

  const cloudBooks = [...(cloudFiles ?? [])].sort((a, b) => a.name.localeCompare(b.name, locale));

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]">
      <div className={`plip-page-gutter shrink-0 pt-[max(0.75rem,env(safe-area-inset-top,0px))] page-desktop:pt-3 ${section === 'settings' ? 'plip-settings-stage' : ''}`}>
        <div className="flex items-center gap-3">
          <h1 className="sr-only page-desktop:not-sr-only text-[18.5px] font-bold tracking-tight text-[var(--plip-ink)]">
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
            className={`plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-4 @[820px]/page:pt-5 ${retainStats ? 'plip-ios-back-retained absolute inset-0' : ''}`}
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
              <AppleAccountSettings account={appleAccount} />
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

              <SettingsModule icon={RefreshCw} label={translate("云盘同步")} titleId="profile-cloud-title"
                className="plip-settings-service">
                <div className="flex flex-wrap gap-2">
                  {cloudProviders.map(({ id, label }) => (
                    <button key={id} type="button"
                      title={translate("连接 {name}", { name: label })}
                      disabled={!cloudSync.available[id] || Boolean(cloudSync.pending) || cloudSync.connected === id}
                      className={`plip-settings-action plip-provider-link plip-brand-${id} inline-flex min-h-8 items-center gap-1.5 rounded-lg px-2.5 text-xs font-semibold enabled:cursor-pointer disabled:opacity-55 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-current`}
                      onClick={() => void cloudSync.connect(id)}>
                      <ProviderLogo brand={id} />
                      {label}
                      {cloudSync.connected === id && <Check className="size-3.5" aria-hidden="true" />}
                    </button>
                  ))}
                  {cloudSync.connected && (
                    <>
                      <button type="button" disabled={Boolean(cloudSync.pending)} onClick={() => void cloudSync.sync()}
                        className="plip-settings-action min-h-8 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-xs font-semibold text-[var(--plip-accent)] enabled:cursor-pointer disabled:opacity-55">
                        {translate("立即同步")}
                      </button>
                      <button type="button" disabled={Boolean(cloudSync.pending)} onClick={cloudSync.disconnect}
                        className="plip-settings-action min-h-8 rounded-lg px-2.5 text-xs text-[var(--plip-ink-soft)] enabled:cursor-pointer">
                        {translate("断开连接")}
                      </button>
                    </>
                  )}
                </div>
                <p role="status" className="text-xs text-[var(--plip-ink-soft)]">
                  {cloudSync.pending === 'sync' ? translate("正在同步书架…")
                    : cloudSync.lastSync ? translate("上次同步 {date}", { date: formatDate(new Date(cloudSync.lastSync), {
                      month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
                    }) })
                    : !cloudSync.web ? translate("云盘同步目前可在网页版连接。")
                    : !cloudSync.supported ? translate("此浏览器无法开启云盘同步。")
                    : translate("同步公开书籍、阅读进度、笔记和书签。")}
                </p>
                {cloudSync.web && cloudSync.supported && !cloudSync.available.dropbox && (
                  <p className="text-xs text-[var(--plip-ink-muted)]">{translate("Dropbox 同步尚未配置。")}</p>
                )}
                {cloudSync.error && (
                  <p role="alert" className="text-xs text-red-600 dark:text-red-400">
                    {cloudSync.error === 'cloud_expired' ? translate("云盘授权已过期，请重新连接。")
                      : cloudSync.error === 'cloud_too_large' ? translate("书架数据过大，无法同步。")
                      : cloudSync.error === 'cloud_authorization_failed' ? translate("云盘授权失败，请重试。")
                      : translate("云盘同步失败，请重试。")}
                  </p>
                )}
              </SettingsModule>

              <SettingsModule icon={MessageSquare} label={translate("对话模型")} titleId="profile-chat-title"
                ref={chatModuleRef} className="scroll-mt-3 outline-none">
                <AgentSettingsFields settings={aiSettings} onChange={onUpdateAiSettings} />
              </SettingsModule>

              <KnowledgeBaseSettings books={books} ref={knowledgeModuleRef} />

              <SettingsModule icon={Headphones} label={translate("语音朗读")} titleId="profile-voice-title">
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
              </SettingsModule>

              {native && (
                <SettingsModule icon={Database} label={translate("WebDAV 云盘导入")} titleId="profile-webdav-title"
                  className="plip-settings-service">
                  <div className="space-y-3 text-xs">
                    {connection ? (
                      <>
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="truncate text-[11px] text-[var(--plip-ink-soft)]">
                            {translate("已连接：")}{connection.url}
                          </span>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              disabled={cloudBusy}
                              onClick={handleRefreshCloud}
                              className="h-7 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-[11px] text-[var(--plip-ink-soft)] disabled:opacity-50 cursor-pointer"
                            >
                              {translate("刷新")}
                            </button>
                            <button
                              type="button"
                              disabled={cloudBusy}
                              onClick={() => {
                                setWebDavSession(null);
                                setConnection(null);
                                setCloudFiles(null);
                                setCloudNotice({ text: translate("已断开 WebDAV 云盘。") });
                              }}
                              className="h-7 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-[11px] text-[var(--plip-ink-muted)] disabled:opacity-50 cursor-pointer"
                            >
                              {translate("断开")}
                            </button>
                          </div>
                        </div>

                        {cloudBooks.length > 0 ? (
                          <ul className="max-h-52 space-y-1.5 overflow-y-auto">
                            {cloudBooks.map((file) => {
                              const issue = bookImportProblem(file.name, importSupport);
                              return (
                                <li
                                  key={file.name}
                                  className="flex items-center justify-between gap-2 rounded-lg bg-[var(--plip-surface)] px-3 py-2"
                                >
                                  <div className="min-w-0">
                                    <p className="truncate font-medium" title={file.name}>
                                      {file.name}
                                    </p>
                                    {file.size !== undefined && (
                                      <p className="text-[10.5px] text-[var(--plip-ink-muted)]">
                                        {formatFileSize(file.size)}
                                      </p>
                                    )}
                                    {issue && <p className="text-[10.5px] text-[var(--plip-ink-soft)]">{issue}</p>}
                                  </div>
                                  <button
                                    type="button"
                                    disabled={cloudBusy || Boolean(issue)}
                                    onClick={() => handleImportCloudFile(file)}
                                    className="h-7 shrink-0 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-[11px] font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white transition disabled:opacity-50 cursor-pointer"
                                  >
                                    {translate("导入")}
                                  </button>
                                </li>
                              );
                            })}
                          </ul>
                        ) : (
                          <p className="text-[11px] text-[var(--plip-ink-muted)]">
                            {cloudFiles === null
                              ? translate("点击刷新查看云盘目录内容。")
                              : translate("此目录没有可导入的电子书文件。")}
                          </p>
                        )}
                      </>
                    ) : (
                      <form onSubmit={handleConnectWebDav} className="space-y-2">
                        <p className="text-[11px] text-[var(--plip-ink-muted)]">
                          {translate("填入 HTTPS WebDAV 目录地址以导入电子书。应用密码仅在本次运行有效。")}
                        </p>
                        <input
                          name="url"
                          type="url"
                          required
                          placeholder="https://example.com/dav/books/"
                          value={endpoint.url}
                          onChange={(e) => setEndpoint({ ...endpoint, url: e.target.value })}
                          disabled={cloudBusy}
                          className="plip-profile-input h-[1.875rem] w-full rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-xs font-medium text-[var(--plip-ink-soft)] outline-none focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)]"
                        />
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                          <input
                            name="username"
                            placeholder={translate("账户名")}
                            value={endpoint.username}
                            onChange={(e) => setEndpoint({ ...endpoint, username: e.target.value })}
                            disabled={cloudBusy}
                            className="plip-profile-input h-[1.875rem] min-w-0 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-xs font-medium text-[var(--plip-ink-soft)] outline-none focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)]"
                          />
                          <input
                            name="password"
                            type="password"
                            placeholder={translate("应用密码")}
                            disabled={cloudBusy}
                            className="plip-profile-input h-[1.875rem] min-w-0 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-xs font-medium text-[var(--plip-ink-soft)] outline-none focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)]"
                          />
                        </div>
                        <button
                          type="submit"
                          disabled={cloudBusy}
                          className="h-[1.875rem] rounded-lg bg-[var(--plip-accent)] px-2.5 text-xs font-medium text-white hover:bg-[var(--plip-accent-hover)] disabled:opacity-55 cursor-pointer"
                        >
                          {translate("连接云盘")}
                        </button>
                      </form>
                    )}
                    {cloudNotice && (
                      <p
                        role={cloudNotice.error ? 'alert' : 'status'}
                        className={`text-xs ${
                          cloudNotice.error ? 'text-red-500' : 'text-[var(--plip-ink-soft)]'
                        }`}
                      >
                        {cloudNotice.text}
                      </p>
                    )}
                  </div>
                </SettingsModule>
              )}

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
}
