import { MotionPresence } from '../common/MotionPresence';
import type { MacUpdate } from '../../hooks/useMacUpdate';
import { MacSoftwareUpdate } from './MacSoftwareUpdate';
import { AppleAccountSettings } from './AppleAccountSettings';
import type { useAppleAccount } from '../../hooks/useAppleAccount';
import { AgentSettingsFields, ExternalAiSettings } from './AgentSettingsFields';
import type { SettingsChange } from '../../hooks/usePersistedSettings';
import { Drawer, DrawerHeader } from '../common/Drawer';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import { formatDate, languageOptions, localizeLabel, setLanguagePreference, useLanguagePreference, useLocale, type LanguagePreference, translate } from '../../lib/i18n';
import { useMemo, useState, type FormEvent } from 'react';
import {
  BarChart3,
  BookOpen,
  Calendar,
  Check,
  ChevronRight,
  Clock,
  Database,
  Download,
  ExternalLink,
  Flame,
  Headphones,
  MessageSquare,
  Sliders,
  Type,
  UserRound,
  Volume2,
  type IconComponent,
} from '../icons/IconfontIcons';
import type {
  AiSettings,
  Annotation,
  BookMeta,
  DailyReadingStats,
  EdgeTtsStatus,
  TtsSettings,
} from '../../types/book';
import { EDGE_NEURAL_VOICES, getEdgeVoiceById } from '../../lib/audio/edgeVoices';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { downloadCloudShare } from '../../lib/native/cloudImport';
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
  section: 'stats' | 'settings';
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
  onPickCloudFiles: () => void;
}


type SettingsDetail = 'chat' | 'embedding' | 'voice' | 'cloud' | 'webdav' | 'external';

function SettingsRow({ icon: Icon, label, value, onClick }: {
  icon: IconComponent;
  label: string;
  value?: string;
  onClick: () => void;
}) {
  return (
    <button type="button" className="plip-settings-row cursor-pointer text-start" aria-haspopup="dialog" onClick={onClick}>
      <Icon className="plip-settings-row-icon" aria-hidden="true" />
      <span className="plip-settings-row-label">{label}</span>
      <span className="plip-settings-row-value">
        {value && <span className="truncate" title={value}>{value}</span>}
        <ChevronRight className="shrink-0" aria-hidden="true" />
      </span>
    </button>
  );
}

function heatColor(level: number) {
  return `color-mix(in srgb, var(--plip-accent) ${level * 25}%, var(--plip-stat-empty))`;
}

export function ProfileStatsView({
  macUpdate,
  appleAccount,
  section: requestedSection,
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
  onPickCloudFiles,
}: ProfileStatsViewProps) {
  const signedIn = Boolean(appleAccount.status.readingStatsKey);
  const section = signedIn ? requestedSection : 'settings';
  const locale = useLocale();
  const languagePreference = useLanguagePreference();

  // WebDAV import state
  const native = isTauriApp();
  const retainStats = native && isIosDevice() && signedIn && section === 'settings';
  const [connection, setConnection] = useState(webDavSession);
  const [endpoint, setEndpoint] = useState(savedWebDavEndpoint);
  const [settingsDetail, setSettingsDetail] = useState<SettingsDetail | null>(null);
  const [cloudFiles, setCloudFiles] = useState<WebDavFile[] | null>(null);
  const [cloudBusy, setCloudBusy] = useState(false);
  const [cloudNotice, setCloudNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [shareLink, setShareLink] = useState('');
  const [shareBusy, setShareBusy] = useState(false);
  const [shareNotice, setShareNotice] = useState<{ text: string; error?: boolean } | null>(null);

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

  async function handleImportShare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (shareBusy) return;
    setShareBusy(true);
    setShareNotice({ text: translate("正在下载电子书…") });
    try {
      const file = await downloadCloudShare(shareLink);
      const issue = bookImportProblem(file.name, importSupport);
      if (issue) throw new Error(issue);
      await onImportCloudBook(file);
      setShareLink('');
      setShareNotice({ text: translate("《{name}》已导入书架。", { name: file.name }) });
    } catch (error) {
      setShareNotice({ text: localizeNativeError(error), error: true });
    } finally {
      setShareBusy(false);
    }
  }

  const cloudBooks = [...(cloudFiles ?? [])].sort((a, b) => a.name.localeCompare(b.name, locale));
  const detailTitles = {
    chat: translate("对话模型"),
    embedding: translate("语义增强检索（可选）"),
    voice: translate("微软神经语音"),
    cloud: translate("云盘导入"),
    webdav: translate("WebDAV 云盘导入"),
    external: translate("外部 AI"),
  };
  const embeddingSelected = Boolean(aiSettings.embeddingEnabled && aiSettings.embeddingPreset && aiSettings.embeddingPreset !== 'none');
  const retrievalLabel = translate(embeddingSelected ? "自定义向量接口" : "本地检索");
  const currentVoice = localizeLabel(getEdgeVoiceById(ttsSettings.edgeVoice).name);
  const closeSettings = () => setSettingsDetail(null);

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)]">
      <header
        data-tauri-drag-region
        className={`plip-page-gutter shrink-0 bg-[var(--plip-surface)]/88 pt-2.5 pb-2.5 @[520px]/page:pt-3.5 @[520px]/page:pb-3.5 backdrop-blur-md ${section === 'settings' ? 'plip-settings-header' : 'border-b border-[var(--plip-border)]'}`}
      >
        <div className="mx-auto flex w-full max-w-[70rem] flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h1 className="flex min-w-0 items-center gap-2 text-base leading-snug font-bold tracking-tight @[640px]/page:text-[18.5px]">
            <UserRound className="size-4.5 text-[var(--plip-accent)] page-desktop:size-5" aria-hidden="true" />
            <span>{translate("我的")}</span>
          </h1>
          {signedIn && <div className="flex shrink-0 items-center rounded-full bg-[var(--plip-surface-muted)] p-0.5 text-xs">
            <button
              type="button"
              aria-pressed={section === 'stats'}
              onClick={() => { closeSettings(); onSectionChange('stats'); }}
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
          </div>}
        </div>
      </header>

      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        {(section === 'stats' || retainStats) && (
          <div
            key="stats"
            data-ios-back-reveal={retainStats ? '' : undefined}
            inert={retainStats}
            className={`plip-motion-page plip-page-gutter plip-content-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain pt-4 @[820px]/page:pt-5 ${retainStats ? 'plip-ios-back-retained absolute inset-0' : ''}`}
          >
            <div className="plip-stats mx-auto grid w-full max-w-[70rem] gap-3 @[720px]/page:gap-4">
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
            className={`${retainStats ? 'plip-motion-screen relative z-10' : 'plip-motion-page'} plip-page-gutter plip-content-scroll plip-settings-stage min-h-0 flex-1 overflow-y-auto overscroll-contain`}
          >
            <div className="plip-profile-settings">
              <AppleAccountSettings account={appleAccount} />
              <section className="plip-settings-group" aria-labelledby="profile-preferences">
                <h2 id="profile-preferences" className="plip-settings-group-title">{translate("偏好设置")}</h2>
                <div className="plip-settings-rows">
                  <div className="plip-settings-row">
                    <Type className="plip-settings-row-icon" aria-hidden="true" />
                    <span className="plip-settings-row-label">{translate("界面语言")}</span>
                    <SelectMenu<LanguagePreference>
                      id="interface-language"
                      label={translate("界面语言")}
                      value={languagePreference}
                      onChange={setLanguagePreference}
                      options={[{ value: 'system', label: translate("跟随系统") }, ...languageOptions]}
                      className="plip-settings-language"
                    />
                  </div>
                  <SettingsRow icon={Headphones} label={translate("语音朗读")} value={currentVoice} onClick={() => setSettingsDetail('voice')} />
                </div>
              </section>

              <section className="plip-settings-group" aria-labelledby="profile-ai">
                <h2 id="profile-ai" className="plip-settings-group-title">{translate("AI 设置")}</h2>
                <div className="plip-settings-rows">
                  <SettingsRow icon={MessageSquare} label={detailTitles.chat} value={aiSettings.model.trim() || undefined} onClick={() => setSettingsDetail('chat')} />
                  <SettingsRow icon={Database} label={detailTitles.embedding} value={retrievalLabel} onClick={() => setSettingsDetail('embedding')} />
                </div>
              </section>

              <section className="plip-settings-group" aria-labelledby="profile-integrations">
                <h2 id="profile-integrations" className="plip-settings-group-title">{translate("服务接入")}</h2>
                <div className="plip-settings-rows">
                  <SettingsRow icon={Download} label={detailTitles.cloud} value="Dropbox · Google Drive" onClick={() => setSettingsDetail('cloud')} />
                  {native && <SettingsRow icon={Database} label={detailTitles.webdav} value={connection ? translate("WebDAV 已连接") : undefined} onClick={() => setSettingsDetail('webdav')} />}
                </div>
              </section>

              <section className="plip-settings-group" aria-labelledby="profile-more">
                <h2 id="profile-more" className="plip-settings-group-title">{translate("更多设置")}</h2>
                <div className="plip-settings-rows">
                  <SettingsRow icon={ExternalLink} label={detailTitles.external} onClick={() => setSettingsDetail('external')} />
                  <MacSoftwareUpdate update={macUpdate} />
                </div>
              </section>
            </div>

            <MotionPresence>{settingsDetail && (
              <Drawer label={detailTitles[settingsDetail]} onClose={closeSettings} width="sm:max-w-[27rem]">
                <DrawerHeader title={detailTitles[settingsDetail]} onClose={closeSettings} />
                <div data-keyboard-scroll="" className="plip-settings-detail min-h-0 flex-1 overflow-y-auto overscroll-contain">
                  {(settingsDetail === 'chat' || settingsDetail === 'embedding') && (
                    <AgentSettingsFields key={settingsDetail} section={settingsDetail} settings={aiSettings} onChange={onUpdateAiSettings} />
                  )}
                  {settingsDetail === 'voice' && (
                    <div className="space-y-2">
                      {!edgeStatus.ready && (
                        <p role="status" className="text-xs text-[var(--plip-ink-soft)]">
                          {translate("当前设备的微软语音不可用。")}
                        </p>
                      )}
                      <div className="grid gap-1.5">
                        {EDGE_NEURAL_VOICES.map((voice) => {
                          const name = localizeLabel(voice.name);
                          const active = ttsSettings.edgeVoice === voice.id;
                          return (
                            <div key={voice.id} className={`plip-voice-option flex items-center gap-2 rounded-xl px-2.5 py-1 ${active ? 'bg-[var(--plip-accent-soft)]' : ''}`}>
                              <button
                                type="button"
                                aria-pressed={active}
                                onClick={() => onUpdateTtsSettings({ edgeVoice: voice.id })}
                                className="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center gap-2 text-start text-[var(--plip-ink)] aria-pressed:text-[var(--plip-accent)]"
                              >
                                <span className="min-w-0 flex-1">
                                  <span className="block text-sm font-semibold">{name}</span>
                                  <span className="mt-0.5 block text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                                    {localizeLabel(voice.tagline)}
                                  </span>
                                </span>
                                {active && <Check className="size-3.5 shrink-0 page-desktop:size-4" aria-hidden="true" />}
                              </button>
                              <button
                                type="button"
                                aria-label={translate("试听 {name}", { name })}
                                title={translate("试听 {name}", { name })}
                                disabled={!edgeStatus.ready}
                                onClick={() => onPreviewEdgeVoice(voice.id, voice.lang)}
                                className="grid size-8 shrink-0 place-items-center rounded-lg text-[var(--plip-accent)] enabled:cursor-pointer enabled:hover:bg-[var(--plip-accent-soft)] disabled:opacity-35 pointer-coarse:size-10"
                              >
                                <Volume2 className="size-3.5 page-desktop:size-4" aria-hidden="true" />
                              </button>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}
                  {settingsDetail === 'cloud' && (
                    <div className="grid gap-4">
                      {native && (
                        <form onSubmit={handleImportShare} className="grid gap-2">
                          <label htmlFor="cloud-share-link" className="text-sm font-semibold">{translate("文件分享链接")}</label>
                          <input
                            id="cloud-share-link"
                            name="link"
                            type="url"
                            required
                            maxLength={4096}
                            autoComplete="off"
                            autoCapitalize="none"
                            spellCheck={false}
                            placeholder="https://"
                            value={shareLink}
                            disabled={shareBusy}
                            aria-invalid={shareNotice?.error || undefined}
                            aria-describedby={shareNotice ? 'cloud-share-status' : undefined}
                            onChange={(event) => {
                              setShareLink(event.target.value);
                              setShareNotice(null);
                            }}
                            className="plip-profile-input w-full rounded-lg px-3 text-base"
                          />
                          <button type="submit" disabled={shareBusy} className="plip-settings-action min-h-11 justify-self-start rounded-lg bg-[var(--plip-accent-soft)] px-3 text-sm font-semibold text-[var(--plip-accent)] enabled:cursor-pointer disabled:opacity-50">
                            {translate("导入")}
                          </button>
                          <p id="cloud-share-status" role="status" className={`empty:hidden text-xs ${shareNotice?.error ? 'text-red-600 dark:text-red-400' : 'text-[var(--plip-ink-soft)]'}`}>
                            {shareNotice?.text}
                          </p>
                        </form>
                      )}
                      <div className={`grid gap-2 ${native ? 'border-t border-[var(--plip-border)] pt-3' : ''}`}>
                        <p className="text-sm text-[var(--plip-ink-soft)]">{translate("从系统文件选择器中的 Dropbox 或 Google Drive 选书。")}</p>
                        <button type="button" disabled={shareBusy} onClick={() => {
                          closeSettings();
                          onPickCloudFiles();
                        }} className="plip-settings-action min-h-11 justify-self-start rounded-lg bg-[var(--plip-surface-muted)] px-3 text-sm font-semibold enabled:cursor-pointer disabled:opacity-50">
                          {translate("从设备选择文件")}
                        </button>
                      </div>
                    </div>
                  )}
                  {settingsDetail === 'webdav' && (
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
                        <form onSubmit={handleConnectWebDav} className="space-y-2.5">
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
                            className="plip-profile-input h-9 w-full rounded-lg bg-[var(--plip-surface-muted)] px-3 text-xs outline-none focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)]"
                          />
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <input
                              name="username"
                              placeholder={translate("账户名")}
                              value={endpoint.username}
                              onChange={(e) => setEndpoint({ ...endpoint, username: e.target.value })}
                              disabled={cloudBusy}
                              className="plip-profile-input h-9 min-w-0 rounded-lg bg-[var(--plip-surface-muted)] px-3 text-xs outline-none focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)]"
                            />
                            <input
                              name="password"
                              type="password"
                              placeholder={translate("应用密码")}
                              disabled={cloudBusy}
                              className="plip-profile-input h-9 min-w-0 rounded-lg bg-[var(--plip-surface-muted)] px-3 text-xs outline-none focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)]"
                            />
                          </div>
                          <button
                            type="submit"
                            disabled={cloudBusy}
                            className="h-8 rounded-lg bg-[var(--plip-accent)] px-3.5 text-xs font-semibold text-white hover:bg-[var(--plip-accent-hover)] disabled:opacity-55 cursor-pointer"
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
                  )}
                  {settingsDetail === 'external' && <ExternalAiSettings showHeading={false} />}
                </div>
              </Drawer>
            )}</MotionPresence>
          </div>
        )}
      </div>
    </div>
  );
}
