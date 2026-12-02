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
  zlibEditionId?: string;
  id: string;
  title: string;
  author: string;
  description?: string;
  publisher?: string;
  language?: string;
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
}

export type BookMetaUpdate = Partial<Pick<BookMeta,
  'title' | 'author' | 'group' | 'coverTheme' | 'pinned' | 'isPrivate' | 'lastReadAt' | 'finished'
>> & {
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

export const READER_THEMES = ['light', 'sepia', 'dark'] as const;
export type ReaderTheme = typeof READER_THEMES[number];
export const READER_PAPER = {
  light: { label: '白纸', bg: '#ffffff' },
  sepia: { label: '暖纸', bg: '#f5f1e8' },
  dark: { label: '夜间', bg: '#202020' },
} as const;
export type ReadingMode = 'scroll' | 'paged' | 'dual';
export type PageFlipStyle = 'curl' | 'slide';
export type FontFamily = 'sans' | 'serif' | 'kai' | 'mono';
export type PageWidth = 'auto' | 'narrow' | 'medium' | 'wide';
export type ZhConvertMode = 'original' | 'simplified' | 'traditional';

export interface ReaderSettings {
  appAppearance: 'light' | 'dark';
  theme: ReaderTheme;
  readingMode: ReadingMode;
  pageFlipStyle: PageFlipStyle;
  fontFamily: FontFamily;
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
  warmFilter: boolean;
  zhConvert: ZhConvertMode;
}

export const DEFAULT_READER_SETTINGS: ReaderSettings = {
  appAppearance: 'light',
  theme: 'light',
  readingMode: 'paged',
  pageFlipStyle: 'curl',
  fontFamily: 'serif',
  fontSize: 19,
  lineHeight: 1.95,
  letterSpacing: 0.02,
  paragraphSpacing: 1.05,
  pageWidth: 'auto',
  textIndent: true,
  justify: true,
  showInlineThoughts: true,
  tapAnywhereNext: false,
  brightness: 1.0,
  warmFilter: false,
  zhConvert: 'original',
};

export type EmbeddingProviderPreset = 'none' | 'siliconflow' | 'openai' | 'ollama' | 'custom';


export interface ModelEndpoint {
  baseUrl: string;
  apiKey: string;
  model: string;
}

export type ApiChatProvider = 'openai-api' | 'glm-api' | 'minimax-api' | 'kimi-api' | 'gemini-api'
  | 'claude-api' | 'deepseek-api' | 'qwen-api' | 'mistral-api';
export type CliChatProvider = 'kimi-account' | 'qwen-account' | 'mistral-account';
export type ChatProvider = ApiChatProvider | CliChatProvider | 'compatible' | 'chatgpt' | 'gemini' | 'minimax-account' | 'claude-account';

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
};

export type AmbientSoundType = 'none' | 'rain' | 'fireplace' | 'breeze' | 'night' | 'cafe';
export type TtsEngine = 'edge' | 'local_zipvoice';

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
  localVoice: string;
  localPromptText: string;
  localPromptName: string;
  customLocalVoices?: CustomLocalVoice[];
  rate: number;
  ambientType: AmbientSoundType;
  ambientVolume: number;
}

export const DEFAULT_TTS_SETTINGS: TtsSettings = {
  engine: 'edge',
  edgeVoice: 'en-US-AvaMultilingualNeural',
  localVoice: 'gentle-female',
  localPromptText: '',
  localPromptName: '',
  rate: 0.85,
  ambientType: 'none',
  ambientVolume: 0.22,
};

export interface EdgeVoiceProfile {
  id: string;
  name: string;
  badge: string;
  tagline: string;
  category: 'featured' | 'dialect' | 'english';
  lang: 'zh' | 'en';
}

export interface EdgeTtsStatus {
  ready: boolean;
  message: string;
}

export interface LocalTtsStatus {
  supported: boolean;
  ready: boolean;
  installing: boolean;
  runtimeReady: boolean;
  modelReady: boolean;
  removable?: boolean;
  customPromptReady: boolean;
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

export interface AgentMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  steps?: AgentToolStep[];
  citations?: RagSearchResult[];
  actionsTaken?: string[];
  createdAt: number;
}
