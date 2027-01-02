import type { BookFormat } from '../lib/parsers/bookFormats';
import type { TranslationLanguage } from '../lib/ai/bookTranslation';
export type { BookFormat } from '../lib/parsers/bookFormats';

export interface InlineFootnote {
  label: string;
  content: string;
}

export type BookBlock =
  | {
      type: 'heading';
      level: 1 | 2 | 3;
      text: string;
      footnotes?: InlineFootnote[];
    }
  | {
      type: 'paragraph';
      text: string;
      isPoetry?: boolean;
      align?: 'left' | 'center' | 'right';
      footnotes?: InlineFootnote[];
      /** Media books: cue timeline in seconds. */
      cueStart?: number;
      cueEnd?: number;
      /** Media books: the placeholder block that stands in for a missing
       *  transcript. It is a note, not a line to read, so it is rendered
       *  as a hint instead of a cue row. */
      isPlaceholder?: boolean;
    }
  | {
      type: 'quote';
      text: string;
      footnotes?: InlineFootnote[];
    }
  | {
      type: 'code';
      text: string;
      language?: string;
    }
  | {
      type: 'list-item';
      text: string;
      ordered?: boolean;
      marker?: string;
      footnotes?: InlineFootnote[];
    }
  | {
      type: 'image';
      src: string;
      alt?: string;
      caption?: string;
      width?: number;
      height?: number;
    }
  | {
      type: 'video';
      src: string;
      poster?: string;
      caption?: string;
      mime?: string;
    }
  | {
      type: 'table';
      headers: string[];
      rows: string[][];
      caption?: string;
    }
  | {
      type: 'divider';
    };

export interface TocItem {
  index: number;
  title: string;
  level: number;
  charCount: number;
}

export interface ChapterData {
  id: string;
  bookId: string;
  index: number;
  title: string;
  level: number;
  charCount: number;
  blocks: BookBlock[];
  pdfPageStarts?: { page: number; blockIndex: number }[];
}

export interface ReadingProgress {
  chapterIndex: number;
  blockIndex: number;
  scrollRatio: number;
  pageIndex?: number;
  comicPageOffset?: number;
  percent: number;
  pdfLayout?: 'original' | 'reflow';
  pdfSourcePage?: number;
}

export interface BookMeta {
  localComicArchive?: boolean;
  id: string;
  title: string;
  author: string;
  description?: string;
  publisher?: string;
  /** Language tag. Imported books may store a list of tags (e.g. ["zh"]). */
  language?: string | string[];
  format: BookFormat;
  fileName: string;
  fileSize: number;
  coverDataUrl?: string;
  coverTheme: string;
  totalChapters: number;
  totalChars: number;
  toc: TocItem[];
  group: string;
  pinned?: boolean;
  isPrivate?: boolean;
  addedAt: number;
  lastReadAt?: number;
  progress: ReadingProgress;
  readingSeconds: number;
  finished: boolean;
  /** Media books: total duration in seconds and whether the source has a video track. */
  mediaDuration?: number;
  mediaHasVideo?: boolean;
  /** External media plugins: direct HTTPS stream URL when playable natively without local archive. */
  mediaStreamUrl?: string;
  /** External media plugins: validated public HTTPS embed URL for non-YouTube iframe playback. */
  mediaEmbedUrl?: string;
  /** External media plugins: true when playback requires a local download rather than direct stream/embed. */
  mediaDownloadRequired?: boolean;
  /** External media plugins: identifier of the `.plipx` plugin that imported this media item. */
  mediaPluginId?: string;
  /** External media plugins: source-scoped external item id used to match collection entries. */
  mediaExternalId?: string;
  /** YouTube videos: embedded IFrame playback by video id. */
  youtubeVideoId?: string;
  /** YouTube videos: a downloaded copy in the media archive plays locally
   *  instead of through the embed (used when embedding is blocked). */
  downloadedVideo?: boolean;
  /** Collections this book belongs to. A book can be in several collections,
   *  and a collection can hold local books, articles and YouTube videos alike. */
  collectionIds?: string[];
  /** YouTube videos: the owner forbids embedding, or the video is
   *  members-only, so the embed cannot play it and a local copy is needed. */
  youtubeRestricted?: boolean;
  /** Imported web pages and external media items: the original source URL so the reader
   *  can show a floating URL bar and switch between converted reader view and the original webpage. */
  sourceUrl?: string;
  /** Cloud name of the original file, when the file itself is the book. */
  originalAsset?: string;
  /** Cloud name & SHA-256 of the downloaded video/audio file in MediaArchive. */
  mediaAsset?: string;
  mediaHash?: string;
}

/**
 * A collection groups books and videos together. It is not tied to any
 * source: a YouTube playlist/channel import creates one, but the user can
 * also create collections by hand and drop any book into them.
 */
export interface CollectionMeta {
  id: string;
  title: string;
  /** Where the collection came from. 'plugin' = external `.plipx` media plugin; 'manual' = created by the user. */
  source: 'youtube-playlist' | 'youtube-channel' | 'plugin' | 'manual';
  /** External `.plipx` plugin id that created or owns this collection, when applicable. */
  sourcePluginId?: string;
  /** Canonical HTTPS listing URL used to refresh this collection via its plugin. */
  sourceUrl?: string;
  /** YouTube playlist id (PL…); absent for channels and manual collections. */
  youtubePlaylistId?: string;
  /** YouTube channel id (UC…) or handle; absent for playlists. */
  youtubeChannelId?: string;
  /** Channel name / author of the source. */
  author?: string;
  /** Cover image: a remote URL or a data URL. */
  cover?: string;
  /** How many entries the collection knows about. */
  itemCount: number;
  /** Entries that are known but not imported into the shelf yet. */
  pendingItems?: CollectionPendingItem[];
  addedAt: number;
  updatedAt: number;
}

/** A video or media entry the collection knows about that is not on the shelf yet. */
export interface CollectionPendingItem {
  videoId: string;
  title: string;
  thumbnail: string;
  durationSeconds: number;
  /** Direct HTTPS item URL for third-party media plugins (optional for YouTube items). */
  url?: string;
}

export type BookMetaUpdate = Partial<Pick<BookMeta,
  'title' | 'author' | 'description' | 'publisher' | 'language' | 'group' | 'coverTheme' | 'pinned' | 'isPrivate' | 'lastReadAt' | 'finished'
  | 'totalChapters' | 'totalChars' | 'toc'
>> & {
  downloadedVideo?: boolean;
  youtubeRestricted?: boolean;
  mediaEmbedUrl?: string;
  mediaDownloadRequired?: boolean;
  collectionIds?: string[];
  coverDataUrl?: string | null;
  progress?: Partial<Omit<ReadingProgress, 'pageIndex'>> & { pageIndex?: number | null };
  readingSecondsDelta?: number;
  minimumProgressPercent?: number;
};

export type HighlightStyle = 'wavy' | 'underline' | 'highlight';
export type HighlightColor = 'blue' | 'amber' | 'pink' | 'green' | 'purple';

export interface ThoughtEntry {
  id: string;
  content: string;
  createdAt: number;
  updatedAt: number;
  isAi?: boolean;
}

export interface Annotation {
  id: string;
  bookId: string;
  chapterIndex: number;
  chapterTitle: string;
  blockIndex: number;
  startOffset: number;
  endOffset: number;
  quote: string;
  translationLanguage?: TranslationLanguage;
  style: HighlightStyle;
  color: HighlightColor;
  thoughts: ThoughtEntry[];
  createdAt: number;
  updatedAt: number;
}

export interface Bookmark {
  id: string;
  bookId: string;
  chapterIndex: number;
  chapterTitle: string;
  blockIndex: number;
  excerpt: string;
  createdAt: number;
}

export const READER_FONT_SIZE_MIN = 12;
export const READER_FONT_SIZE_MAX = 22;

export const READER_THEMES = ['light', 'sepia', 'dark'] as const;
export type ReaderTheme = typeof READER_THEMES[number];
export const READER_PAPER = {
  light: { label: '白纸', bg: '#ffffff' },
  sepia: { label: '暖纸', bg: '#f5f1e8' },
  dark: { label: '夜间', bg: '#202020' },
} as const;
export const DARK_READER_BACKGROUNDS = [
  { id: 'carbon', label: '纯黑', bg: '#202020' },
  { id: 'graphite', label: '深灰', bg: '#303032' },
  { id: 'slate', label: '灰蓝', bg: '#2a2e37' },
] as const;
export type DarkReaderBackground = typeof DARK_READER_BACKGROUNDS[number]['id'];
export type ReadingMode = 'scroll' | 'paged' | 'dual';
export type PageFlipStyle = 'curl' | 'slide' | 'none';
export type FontFamily = 'sans' | 'serif' | 'kai' | 'mono';
export type PageWidth = 'auto' | 'narrow';
export type ZhConvertMode = 'original' | 'simplified' | 'traditional';

export const TRANSLATION_TEXT_COLOR_OPTIONS = [
  { id: 'amber', label: '浅茶棕', light: '#7c624c', dark: '#b6997e' },
  { id: 'muted', label: '浅灰', light: '#6e7681', dark: '#8b919a' },
  { id: 'blue', label: '灰蓝', light: '#4a6b8a', dark: '#7da2c4' },
] as const;

export type TranslationTextColor = typeof TRANSLATION_TEXT_COLOR_OPTIONS[number]['id'];

export const DEFAULT_TRANSLATION_TEXT_COLOR: TranslationTextColor = 'amber';

export function resolveTranslationTextColor(
  color: TranslationTextColor | string | undefined,
  theme: ReaderTheme,
): string {
  const preset =
    TRANSLATION_TEXT_COLOR_OPTIONS.find(option => option.id === color)
    ?? TRANSLATION_TEXT_COLOR_OPTIONS[0];
  return theme === 'dark' ? preset.dark : preset.light;
}

export const ACCENT_COLORS = [
  { id: 'blue', label: '蓝色', light: '#1b88ee', dark: '#3397f5' },
  { id: 'purple', label: '紫色', light: '#8b5cf6', dark: '#9a71f7' },
  { id: 'rose', label: '玫红', light: '#e54666', dark: '#ee5977' },
  { id: 'amber', label: '琥珀', light: '#dc6810', dark: '#e6751d' },
  { id: 'green', label: '绿色', light: '#1f9d53', dark: '#28a95d' },
  { id: 'teal', label: '青色', light: '#0a94a3', dark: '#16a3b3' },
] as const;

export type AccentColor = typeof ACCENT_COLORS[number]['id'];

export const SHELL_PALETTES = [
  { id: 'slate', label: '清透 Slate' },
  { id: 'neutral', label: '原灰白' },
] as const;

export type ShellPalette = typeof SHELL_PALETTES[number]['id'];

export const SHELL_AURAS = [
  { id: 'radiant', label: 'Radiant 晨光' },
  { id: 'accent', label: '随主题色' },
  { id: 'off', label: '纯净底' },
] as const;

export type ShellAura = typeof SHELL_AURAS[number]['id'];

export const SHELL_LAYOUTS = [
  { id: 'inset', label: '悬浮画布' },
  { id: 'split', label: '经典分栏' },
] as const;

export type ShellLayout = typeof SHELL_LAYOUTS[number]['id'];

const RADIANT_SHELL_AURA_LIGHT: readonly [string, string, string] = ['#fff1be', '#ee87cb', '#b060ff'];
const RADIANT_SHELL_AURA_DARK: readonly [string, string, string] = ['#d97757', '#e052a0', '#8b5cf6'];
const LIGHT_ACCENT_SHELL_AURAS: Record<AccentColor, readonly [string, string, string]> = {
  blue:   ['#fff1be', '#93c5fd', '#6366f1'],
  purple: ['#fff1be', '#ee87cb', '#8b5cf6'],
  rose:   ['#fff1be', '#fda4af', '#e54666'],
  amber:  ['#fef3c7', '#fdba74', '#dc6810'],
  green:  ['#fef9c3', '#86efac', '#1f9d53'],
  teal:   ['#fef9c3', '#67e8f9', '#0a94a3'],
};
const DARK_ACCENT_SHELL_AURAS: Record<AccentColor, readonly [string, string, string]> = {
  blue:   ['#38bdf8', '#3b82f6', '#6366f1'],
  purple: ['#c084fc', '#8b5cf6', '#ec4899'],
  rose:   ['#fb7185', '#f43f5e', '#d946ef'],
  amber:  ['#fbbf24', '#f97316', '#f43f5e'],
  green:  ['#34d399', '#10b981', '#06b6d4'],
  teal:   ['#2dd4bf', '#06b6d4', '#3b82f6'],
};

export function resolveShellAuraStops(
  aura: ShellAura | undefined,
  accent: AccentColor | undefined,
  appearance: 'light' | 'dark' = 'light',
): readonly [string, string, string] | null {
  if (!aura || aura === 'off') return null;
  if (aura === 'accent') {
    const palette = appearance === 'dark' ? DARK_ACCENT_SHELL_AURAS : LIGHT_ACCENT_SHELL_AURAS;
    return palette[accent ?? 'blue'] ?? palette.blue;
  }
  return appearance === 'dark' ? RADIANT_SHELL_AURA_DARK : RADIANT_SHELL_AURA_LIGHT;
}

export function resolveShellAuraGradient(
  aura: ShellAura | undefined,
  accent: AccentColor | undefined,
  appearance: 'light' | 'dark' = 'light',
  orientation: 'canopy' | 'rail' = 'canopy',
): string | null {
  const stops = resolveShellAuraStops(aura, accent, appearance);
  if (!stops) return null;
  if (appearance === 'light') {
    return `linear-gradient(115deg, ${stops[0]} 22%, ${stops[1]} 66%, ${stops[2]} 100%)`;
  }
  if (orientation === 'rail') {
    return `linear-gradient(168deg, ${stops[0]} 0%, ${stops[1]} 46%, ${stops[2]} 88%)`;
  }
  return `linear-gradient(108deg, ${stops[0]} 6%, ${stops[1]} 52%, ${stops[2]} 96%)`;
}

function mixHex(hex: string, toward: string, amount: number) {
  const channel = (value: string, index: number) => parseInt(value.slice(1 + index * 2, 3 + index * 2), 16);
  const mixed = [0, 1, 2].map(index => Math.round(
    channel(hex, index) * (1 - amount) + channel(toward, index) * amount,
  ));
  return `#${mixed.map(channel => channel.toString(16).padStart(2, '0')).join('')}`;
}

function hexAlpha(hex: string, alpha: number) {
  const value = parseInt(hex.slice(1), 16);
  return `rgba(${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}, ${alpha})`;
}

/** The blue default stays on the stylesheet. Any other choice overrides it. */
export function resolveAccent(id: AccentColor | undefined, appearance: 'light' | 'dark') {
  const preset = ACCENT_COLORS.find(color => color.id === id) ?? ACCENT_COLORS[0];
  if (preset.id === 'blue') return null;
  const accent = appearance === 'dark' ? preset.dark : preset.light;
  return {
    accent,
    hover: mixHex(accent, appearance === 'dark' ? '#ffffff' : '#000000', 0.12),
    soft: hexAlpha(accent, appearance === 'dark' ? 0.15 : 0.095),
  };
}

export interface ReaderSettings {
  appAppearance: 'light' | 'dark';
  accent: AccentColor;
  shellPalette: ShellPalette;
  shellAura: ShellAura;
  shellLayout: ShellLayout;
  theme: ReaderTheme;
  /** Optional id of a plugin-registered declarative `reader.theme`; falls back to `theme` when unavailable. */
  customThemeId?: string;
  readingMode: ReadingMode;
  pageFlipStyle: PageFlipStyle;
  fontFamily: FontFamily;
  /** Optional id of a user-imported custom font stored locally in IndexedDB. */
  customFontId?: string;
  fontSize: number;
  lineHeight: number;
  letterSpacing: number;
  paragraphSpacing: number;
  pageWidth: PageWidth;
  textIndent: boolean;
  justify: boolean;
  showInlineThoughts: boolean;
  tapAnywhereNext: boolean;
  brightness: number;
  /** On native mobile, keep OS screen brightness unless the user adjusts it. */
  followSystemBrightness?: boolean;
  warmFilter: boolean;
  paperTexture: boolean;
  darkPaperBg?: DarkReaderBackground;
  /** High-contrast monochrome E-Ink mode: zero animations, instant page cuts, low-RAM profile. */
  einkMode?: boolean;
  volumePageTurn?: boolean;
  keepScreenOn?: boolean;
  hideStatusBar?: boolean;
  zhConvert: ZhConvertMode;
  translationTextColor?: TranslationTextColor;
  /** Automatically trim outer white margins in original PDF view. */
  pdfAutoCrop?: boolean;
}

declare const __PLIP_EINK_BUILD__: boolean | undefined;
const EINK_BUILD_DEFAULT = typeof __PLIP_EINK_BUILD__ === 'boolean' && __PLIP_EINK_BUILD__;

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  appAppearance: 'light',
  accent: 'blue',
  shellPalette: EINK_BUILD_DEFAULT ? 'neutral' : 'slate',
  shellAura: EINK_BUILD_DEFAULT ? 'off' : 'accent',
  shellLayout: 'inset',
  theme: 'light',
  readingMode: 'paged',
  pageFlipStyle: EINK_BUILD_DEFAULT ? 'none' : 'curl',
  fontFamily: 'serif',
  fontSize: 16,
  lineHeight: 2.2,
  letterSpacing: 0.02,
  paragraphSpacing: 1.05,
  pageWidth: 'auto',
  textIndent: true,
  justify: true,
  showInlineThoughts: true,
  tapAnywhereNext: false,
  brightness: 1.0,
  followSystemBrightness: true,
  warmFilter: false,
  paperTexture: !EINK_BUILD_DEFAULT,
  darkPaperBg: 'carbon',
  einkMode: EINK_BUILD_DEFAULT,
  volumePageTurn: EINK_BUILD_DEFAULT,
  keepScreenOn: false,
  hideStatusBar: false,
  zhConvert: 'original',
  translationTextColor: DEFAULT_TRANSLATION_TEXT_COLOR,
};

export const MOBILE_READER_TYPOGRAPHY_DEFAULTS = {
  lineHeight: 1.8,
  letterSpacing: 0.02,
  paragraphSpacing: 0.75,
} as const;

export function resolveDefaultReaderSettings(handheld: boolean): ReaderSettings {
  return handheld
    ? { ...DEFAULT_READER_SETTINGS, ...MOBILE_READER_TYPOGRAPHY_DEFAULTS }
    : DEFAULT_READER_SETTINGS;
}

export type EmbeddingProviderPreset = 'none' | 'siliconflow' | 'openai' | 'ollama' | 'local-gguf' | 'custom';


export interface ModelEndpoint {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export type ApiChatProvider = 'openai-api' | 'glm-api' | 'minimax-api' | 'kimi-api' | 'gemini-api'
  | 'claude-api' | 'deepseek-api' | 'qwen-api' | 'mistral-api';
export type CliChatProvider = 'kimi-account' | 'qwen-account' | 'mistral-account';
export type ChatProvider = ApiChatProvider | CliChatProvider | 'compatible' | 'chatgpt' | 'gemini' | 'minimax-account' | 'claude-account';

export type WebSearchProvider =
  | 'auto'
  | 'native'
  | 'tavily'
  | 'bocha'
  | 'zhipu'
  | 'perplexity'
  | 'brave'
  | 'exa'
  | 'serper'
  | 'searxng';

export interface AiSettings extends ModelEndpoint {
  chatProvider?: ChatProvider;
  chatGptModel?: string;
  geminiModel?: string;
  claudeModel?: string;
  miniMaxModel?: string;
  kimiModel?: string;
  qwenModel?: string;
  mistralModel?: string;
  savedChatProviders?: Partial<Record<ApiChatProvider, ModelEndpoint>>;
  savedEmbeddingProviders?: Partial<Record<Exclude<EmbeddingProviderPreset, 'none'>, ModelEndpoint>>;
  embeddingEnabled?: boolean;
  embeddingPreset?: EmbeddingProviderPreset;
  embeddingBaseUrl?: string;
  embeddingApiKey?: string;
  embeddingModel?: string;
  rerankEnabled?: boolean;
  rerankBaseUrl?: string;
  rerankApiKey?: string;
  rerankModel?: string;
  webSearchEnabled?: boolean;
  webSearchProvider?: WebSearchProvider;
  webSearchApiKey?: string;
  webSearchBaseUrl?: string;
}

export const MAGPIE_CHAT_DEFAULTS: ModelEndpoint = {
  baseUrl: 'http://127.0.0.1:3425/v1',
  model: 'auto/deepseek-v4.1-flash',
  apiKey: '',
};

export const DEFAULT_AI_SETTINGS: AiSettings = {
  ...MAGPIE_CHAT_DEFAULTS,
  embeddingEnabled: false,
  embeddingPreset: 'none',
  embeddingBaseUrl: '',
  embeddingApiKey: '',
  embeddingModel: '',
  rerankEnabled: false,
  rerankBaseUrl: '',
  rerankApiKey: '',
  rerankModel: '',
  webSearchEnabled: true,
  webSearchProvider: 'auto',
  webSearchApiKey: '',
  webSearchBaseUrl: '',
};

export type TtsEngine = 'edge' | 'local_zipvoice';
export type LocalTtsQuality = 'fast' | 'balanced' | 'high';
export type TtsSentencePauseMs = 0 | 120 | 300;

const isMobileAudioDevice = typeof navigator !== 'undefined'
  && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

export function localTtsQualitySteps(quality?: LocalTtsQuality, _variant?: LocalTtsModelVariant): number {
  // On mobile CPU, the distilled ZipVoice model's 4-step profile keeps lookahead ahead of playback.
  if (isMobileAudioDevice) {
    if (quality === 'high') return 6;
    return 4;
  }
  if (quality === 'high') return 8;
  if (quality === 'fast') return 4;
  return 6;
}

export interface CustomLocalVoice {
  id: string;
  name: string;
  promptText: string;
  fileName: string;
  createdAt: number;
}

export interface TtsSettings {
  engine: TtsEngine;
  edgeVoice: string;
  localModelVariant?: LocalTtsModelVariant;
  localVoice: string;
  localEnglishVoice?: string;
  localQwenVoice?: string;
  localPromptText: string;
  localPromptName: string;
  localQuality?: LocalTtsQuality;
  customLocalVoices?: CustomLocalVoice[];
  rate: number;
  sentencePauseMs?: TtsSentencePauseMs;
}

export const DEFAULT_TTS_SETTINGS: TtsSettings = {
  engine: 'edge',
  edgeVoice: 'en-US-AvaMultilingualNeural',
  localVoice: 'news-female',
  localEnglishVoice: 'british-male',
  localQwenVoice: 'serena',
  localPromptText: '',
  localPromptName: '',
  localQuality: 'balanced',
  rate: 0.85,
  sentencePauseMs: 0,
};

export type EdgeVoiceLang = 'zh' | 'en' | 'ja' | 'ko' | 'fr' | 'de' | 'es';

export interface EdgeVoiceProfile {
  id: string;
  name: string;
  badge: string;
  tagline: string;
  category: 'featured' | 'dialect' | 'english' | 'japanese' | 'korean' | 'international';
  lang: EdgeVoiceLang;
}

export interface EdgeTtsStatus {
  ready: boolean;
  message: string;
}

export type LocalTtsModelVariant = 'compact' | 'fp32' | 'qwen3';

export interface LocalTtsStatus {
  supported: boolean;
  ready: boolean;
  installing: boolean;
  runtimeReady: boolean;
  modelReady: boolean;
  removable?: boolean;
  customPromptReady: boolean;
  qwen3Supported?: boolean;
  modelVariant?: LocalTtsModelVariant;
  installedVariants?: LocalTtsModelVariant[];
  message: string;
  progress?: LocalTtsProgress | null;
}

export interface LocalTtsProgress {
  stage: string;
  progress: number;
  message: string;
}

export interface LocalMtStatus {
  supported: boolean;
  ready: boolean;
  installing: boolean;
  runtimeReady: boolean;
  modelReady: boolean;
  removable?: boolean;
  modelName: string;
  message: string;
  progress?: LocalMtProgress | null;
}

export interface LocalMtProgress {
  stage: string;
  progress: number;
  message: string;
}

export interface AiChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  quote?: string;
  chapterIndex?: number;
  references?: Array<{
    chapterIndex: number;
    chapterTitle: string;
    blockIndex: number;
    excerpt: string;
  }>;
  createdAt: number;
}

export interface ParsedBookResult {
  meta: BookMeta;
  chapters: ChapterData[];
}

export interface DailyReadingStats {
  date: string;
  seconds: number;
}

export interface GlobalSearchHit {
  bookId: string;
  chapterIndex: number;
  chapterTitle: string;
  blockIndex: number;
  textOffset: number;
  snippet: string;
}

export interface ReaderDestination {
  chapterIndex?: number;
  blockIndex?: number;
  textOffset?: number;
  searchQuery?: string;
  translationLanguage?: TranslationLanguage;
}

export interface RagBookStatus {
  bookId: string;
  bookTitle: string;
  chunkCount: number;
  vectorCount: number;
  embeddingModel?: string | null;
  indexed: boolean;
  updatedAt?: number | null;
}

export interface RagIndexStats {
  totalBooks: number;
  indexedBooks: number;
  totalChunks: number;
  totalVectors: number;
  books: RagBookStatus[];
}

export interface RagSearchResult {
  source?: { blockIndex: number; startOffset: number; quote: string };
  chunkId: string;
  bookId: string;
  bookTitle: string;
  chapterIndex: number;
  chapterTitle: string;
  blockStart: number;
  blockEnd: number;
  content: string;
  snippet: string;
  score: number;
  bm25Score: number;
  vectorScore?: number | null;
  matchMode: 'hybrid' | 'bm25' | 'vector' | string;
  matchedTerms: string[];
  contentHash?: string;
  rawRrfScore?: number;
  bm25Rank?: number | null;
  vectorRank?: number | null;
}

export interface AgentToolStep {
  id: string;
  toolName: string;
  toolLabel: string;
  argsSummary: string;
  resultSummary?: string;
  status: 'running' | 'done' | 'error';
  durationMs?: number;
}

export interface AgentWebSource {
  url: string;
  title: string;
  snippet: string;
  siteName?: string;
  publishedAt?: string;
  engine?: string;
  fetched?: boolean;
}

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  imageDataUrl?: string;
  steps?: AgentToolStep[];
  citations?: RagSearchResult[];
  webSources?: AgentWebSource[];
  actionsTaken?: string[];
  createdAt: number;
}
