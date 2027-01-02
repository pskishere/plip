import { invoke } from '@tauri-apps/api/core';
import { formatBookAuthor } from '../i18n/libraryLabels';
import { formatDate, translate } from '../i18n';
import { chapterTitle } from '../utils/chapterTitles.ts';
import type {
  AiSettings,
  Annotation,
  BookMeta,
  Bookmark,
  DailyReadingStats,
  ReaderSettings,
  TtsSettings,
} from '../../types/book';
import {
  ACCENT_COLORS,
  DARK_READER_BACKGROUNDS,
  DEFAULT_AI_SETTINGS,
  DEFAULT_READER_SETTINGS,
  DEFAULT_TRANSLATION_TEXT_COLOR,
  DEFAULT_TTS_SETTINGS,
  MAGPIE_CHAT_DEFAULTS,
  MOBILE_READER_TYPOGRAPHY_DEFAULTS,
  READER_FONT_SIZE_MAX,
  READER_FONT_SIZE_MIN,
  resolveDefaultReaderSettings,
  SHELL_AURAS,
  SHELL_LAYOUTS,
  SHELL_PALETTES,
  TRANSLATION_TEXT_COLOR_OPTIONS,
} from '../../types/book';
import { isHandheldDevice } from '../mobilePerf';
import { isTauriApp } from '../native/tauriBridge';
import { getEdgeVoiceById } from '../audio/edgeVoices';
import { getLocalVoiceById, isEnglishLocalVoice, isQwen3LocalVoice } from '../audio/localVoices';
import { getLocalDateKey } from '../utils';
import { getKV, setKV } from './dbCore';
import { sortAnnotations } from './dbAnnotations';

export async function getReaderSettings(): Promise<ReaderSettings> {
  type StoredSettings = Omit<Partial<ReaderSettings>, 'theme'> & { theme?: string; customPaperBg?: string };
  const handheld = isHandheldDevice();
  const defaults = resolveDefaultReaderSettings(handheld);
  const { theme: previous, customPaperBg: _customPaperBg, ...saved } = await getKV<StoredSettings>('reader_settings') ?? {};
  let migratedTypography: Partial<ReaderSettings> | undefined;
  const isLegacyUntouchedDefault =
    saved.lineHeight === 1.95
    && (saved.letterSpacing ?? DEFAULT_READER_SETTINGS.letterSpacing) === DEFAULT_READER_SETTINGS.letterSpacing
    && saved.paragraphSpacing === DEFAULT_READER_SETTINGS.paragraphSpacing;
  if (handheld) {
    const migrated = await getKV<boolean>('reader_settings_mobile_typo_v1');
    if (!migrated) {
      await setKV('reader_settings_mobile_typo_v1', true);
      const isUntouchedDesktopDefault =
        (saved.lineHeight === DEFAULT_READER_SETTINGS.lineHeight || saved.lineHeight === 1.95)
        && (saved.letterSpacing ?? DEFAULT_READER_SETTINGS.letterSpacing) === DEFAULT_READER_SETTINGS.letterSpacing
        && saved.paragraphSpacing === DEFAULT_READER_SETTINGS.paragraphSpacing;
      if (isUntouchedDesktopDefault) {
        migratedTypography = MOBILE_READER_TYPOGRAPHY_DEFAULTS;
      }
    } else if (isLegacyUntouchedDefault) {
      migratedTypography = MOBILE_READER_TYPOGRAPHY_DEFAULTS;
    }
  } else if (isLegacyUntouchedDefault) {
    migratedTypography = {
      lineHeight: DEFAULT_READER_SETTINGS.lineHeight,
      letterSpacing: DEFAULT_READER_SETTINGS.letterSpacing,
      paragraphSpacing: DEFAULT_READER_SETTINGS.paragraphSpacing,
    };
  }
  const wasDark = previous === 'dark' || previous === 'amoled';
  const appAppearance = saved.appAppearance === 'light' || saved.appAppearance === 'dark'
    ? saved.appAppearance : wasDark ? 'dark' : 'light';
  const theme: ReaderSettings['theme'] = appAppearance;
  const accent = ACCENT_COLORS.find(color => color.id === saved.accent)?.id ?? 'blue';
  const shellPalette = SHELL_PALETTES.find(item => item.id === saved.shellPalette)?.id ?? defaults.shellPalette;
  const shellAura = SHELL_AURAS.find(item => item.id === saved.shellAura)?.id ?? defaults.shellAura;
  const shellLayout = SHELL_LAYOUTS.find(item => item.id === saved.shellLayout)?.id ?? defaults.shellLayout;
  const darkPaperBg = DARK_READER_BACKGROUNDS.find(item => item.id === saved.darkPaperBg)?.id ?? defaults.darkPaperBg;
  const pageWidth: ReaderSettings['pageWidth'] =
    saved.pageWidth === 'narrow' ? 'narrow' : defaults.pageWidth;
  const pageFlipStyle: ReaderSettings['pageFlipStyle'] =
    saved.pageFlipStyle === 'curl' || saved.pageFlipStyle === 'slide' || saved.pageFlipStyle === 'none'
      ? saved.pageFlipStyle
      : defaults.pageFlipStyle;
  const fontSize = typeof saved.fontSize === 'number' && Number.isFinite(saved.fontSize)
    ? Math.min(READER_FONT_SIZE_MAX, Math.max(READER_FONT_SIZE_MIN, Math.round(saved.fontSize)))
    : defaults.fontSize;
  const einkMode = typeof saved.einkMode === 'boolean' ? saved.einkMode : Boolean(defaults.einkMode);
  const volumePageTurn = typeof saved.volumePageTurn === 'boolean' ? saved.volumePageTurn : Boolean(defaults.volumePageTurn);
  const translationTextColor =
    TRANSLATION_TEXT_COLOR_OPTIONS.find(item => item.id === saved.translationTextColor)?.id
    ?? defaults.translationTextColor
    ?? DEFAULT_TRANSLATION_TEXT_COLOR;
  const resolved: ReaderSettings = {
    ...defaults,
    ...saved,
    ...migratedTypography,
    fontSize,
    theme,
    appAppearance,
    accent,
    shellPalette,
    shellAura,
    shellLayout,
    darkPaperBg,
    pageWidth,
    pageFlipStyle,
    einkMode,
    volumePageTurn,
    translationTextColor,
  };
  if (migratedTypography) {
    await setKV('reader_settings', resolved);
  }
  return resolved;
}

export async function saveReaderSettings(settings: ReaderSettings): Promise<void> {
  await setKV('reader_settings', settings);
}

export async function getAiSettings(): Promise<AiSettings> {
  const saved = await getKV<Partial<AiSettings> & { mode?: string }>('ai_settings');
  const { mode: _oldMode, ...settings } = saved ?? {};
  if (!settings.embeddingEnabled && (!settings.embeddingPreset || settings.embeddingPreset === 'none') &&
      !settings.embeddingApiKey && settings.embeddingBaseUrl === 'https://api.siliconflow.cn/v1' &&
      settings.embeddingModel === 'BAAI/bge-m3') {
    settings.embeddingBaseUrl = '';
    settings.embeddingModel = '';
  }
  const chat = { baseUrl: settings.baseUrl ?? '', model: settings.model ?? '', apiKey: settings.apiKey ?? '' };
  const configured = Object.values(chat).some(value => value.trim());
  return { ...DEFAULT_AI_SETTINGS, ...settings, ...(configured ? chat : MAGPIE_CHAT_DEFAULTS) };
}

export async function saveAiSettings(settings: AiSettings): Promise<void> {
  await setKV('ai_settings', settings);
}

export async function getTtsSettings(): Promise<TtsSettings> {
  const saved = await getKV<Partial<TtsSettings>>('tts_settings');
  const defaults = DEFAULT_TTS_SETTINGS;
  const customLocalVoices = Array.isArray(saved?.customLocalVoices) ? saved.customLocalVoices : undefined;
  const localQuality = saved?.localQuality === 'fast' || saved?.localQuality === 'balanced' || saved?.localQuality === 'high'
    ? saved.localQuality
    : defaults.localQuality;
  const sentencePauseMs = saved?.sentencePauseMs === 0 || saved?.sentencePauseMs === 120 || saved?.sentencePauseMs === 300
    ? saved.sentencePauseMs
    : defaults.sentencePauseMs;
  const resolvedLocalVoice = getLocalVoiceById(saved?.localVoice ?? defaults.localVoice, customLocalVoices).id;
  const migratedFromEn = isEnglishLocalVoice(resolvedLocalVoice);
  const localVoice = migratedFromEn ? defaults.localVoice : resolvedLocalVoice;
  const rawLocalEnglishVoice = saved?.localEnglishVoice ?? (migratedFromEn ? resolvedLocalVoice : defaults.localEnglishVoice);
  const localEnglishVoice = isEnglishLocalVoice(rawLocalEnglishVoice)
    ? rawLocalEnglishVoice
    : (defaults.localEnglishVoice ?? 'british-male');
  const localQwenVoice = isQwen3LocalVoice(saved?.localQwenVoice)
    ? saved!.localQwenVoice
    : (defaults.localQwenVoice ?? 'serena');
  const localModelVariant =
    saved?.localModelVariant === 'qwen3'
      ? 'qwen3'
      : saved?.localModelVariant === 'fp32' || saved?.localModelVariant === 'compact'
        ? saved.localModelVariant
        : undefined;
  return {
    engine: saved?.engine === 'local_zipvoice' ? 'local_zipvoice' : defaults.engine,
    edgeVoice: getEdgeVoiceById(saved?.edgeVoice ?? defaults.edgeVoice).id,
    ...(localModelVariant ? { localModelVariant } : {}),
    localVoice,
    localEnglishVoice,
    localQwenVoice,
    localPromptText: typeof saved?.localPromptText === 'string' ? saved.localPromptText : defaults.localPromptText,
    localPromptName: typeof saved?.localPromptName === 'string' ? saved.localPromptName : defaults.localPromptName,
    localQuality,
    customLocalVoices,
    rate: saved?.rate ?? defaults.rate,
    sentencePauseMs,
  };
}

export async function saveTtsSettings(settings: TtsSettings): Promise<void> {
  await setKV('tts_settings', settings);
}

// The reading history belongs to the device now that no account keys it.
export const LOCAL_READING_STATS_KEY = 'daily_stats:local';

export async function getDailyStats(key: string): Promise<DailyReadingStats[]> {
  return (await getKV<DailyReadingStats[]>(key)) ?? [];
}

// The history lived under a single key before it followed the account. Move it
// to the local key once, so the streak survives the switch.
export async function migrateLegacyDailyStats(): Promise<void> {
  const local = await getKV<DailyReadingStats[]>(LOCAL_READING_STATS_KEY);
  if (local) return;
  const legacy = await getKV<DailyReadingStats[]>('daily_stats');
  if (!legacy) return;
  await setKV(LOCAL_READING_STATS_KEY, legacy);
}

let pendingReadingStatsUpdate: Promise<unknown> = Promise.resolve();

export function addTodayReadingSeconds(key: string, seconds: number): Promise<DailyReadingStats[]> {
  const today = getLocalDateKey();
  if (isTauriApp()) return invoke('db_add_reading_seconds', { key, date: today, seconds });
  const update = pendingReadingStatsUpdate.then(async () => {
    const stats = await getDailyStats(key);
    if (seconds <= 0) return stats;
    const existing = stats.find((day) => day.date === today);
    if (existing) {
      existing.seconds += seconds;
    } else {
      stats.push({ date: today, seconds });
    }
    await setKV(key, stats);
    return stats;
  });
  pendingReadingStatsUpdate = update.catch(() => {});
  return update;
}

export function formatNotesAsMarkdown(
  book: BookMeta,
  annotations: Annotation[],
  bookmarks: Bookmark[],
): string {
  const lines: string[] = [];
  lines.push(translate("# 《{title}》读书笔记", { title: book.title }));
  lines.push('');
  lines.push(translate("- **作者**：{author}", { author: formatBookAuthor(book.author) }));
  lines.push(translate("- **阅读进度**：{value1}%", { value1: Math.round(book.progress.percent) }));
  lines.push(translate("- **划线与想法**：{length} 条", { length: annotations.length }));
  lines.push(translate("- **导出时间**：{value1}", { value1: formatDate(Date.now(), { dateStyle: "medium", timeStyle: "short" }) }));
  lines.push('');
  lines.push('---');
  lines.push('');

  const byChapter = new Map<number, { title: string; items: Annotation[] }>();
  for (const anno of sortAnnotations([...annotations])) {
    const entry = byChapter.get(anno.chapterIndex) ?? {
      title: anno.chapterTitle || chapterTitle(anno.chapterIndex),
      items: [],
    };
    entry.items.push(anno);
    byChapter.set(anno.chapterIndex, entry);
  }

  for (const [, group] of [...byChapter.entries()].sort((a, b) => a[0] - b[0])) {
    lines.push(`## ${group.title}`);
    lines.push('');
    for (const item of group.items) {
      lines.push(`> ${item.quote.replace(/\n/g, '\n> ')}`);
      lines.push('');
      for (const t of item.thoughts) {
        const tag = t.isAi ? translate("AI 伴读") : translate("想法");
        lines.push(`**${tag}**：${t.content}`);
        lines.push('');
      }
    }
  }

  if (bookmarks.length > 0) {
    lines.push(translate("## 书签"));
    lines.push('');
    for (const bm of bookmarks) {
      lines.push(`- **${bm.chapterTitle}**：${bm.excerpt}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}
