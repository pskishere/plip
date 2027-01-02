import { localizeLabel } from "../i18n";
import {
  EDGE_NEURAL_VOICES,
  LOCAL_QWEN3_VOICES,
  LOCAL_ZIPVOICE_VOICES,
  type AgentBookImportHandler,
  type AgentSourcePluginBridge,
  type AgentWebAccessTransport,
  type AgentWebArticleImportHandler,
  type LocalVoiceLang,
} from "../../../core/plugins/hostAiSdk";
import type {
  AgentToolStep,
  AgentWebSource,
  AiSettings,
  Annotation,
  BookMeta,
  ChapterData,
  DailyReadingStats,
  RagSearchResult,
  ReaderSettings,
} from "../../../types/book";
import type { AudioCommandResult, SleepTimerOption } from "../../../hooks/useAudiobook";
import { AGENT_APP_TOOLS } from "../agentAppOperations";
import type { ApprovalGrantStore } from "../harness/approvalGrants";
import type { AskUserHandler } from "../harness/askUser";

export interface AgentRuntimeContext {
  books: BookMeta[];
  annotations: Annotation[];
  dailyStats: DailyReadingStats[] | null;
  readerSettings: ReaderSettings;
  aiSettings: AiSettings;
  /** Whether the built-in Notes plugin (`feature.notes`) is enabled; hides annotation data from the agent. */
  notesEnabled?: boolean;
  /** Whether online web search & webpage fetch are enabled for this turn (always disabled in private book contexts). */
  webSearchEnabled?: boolean;
  /** Optional web transport override for testing. */
  webTransport?: AgentWebAccessTransport;
  /** Optional external source plugin bridge override for testing. */
  sourcePluginBridge?: AgentSourcePluginBridge;
  /** Optional chapter loader override for testing. */
  chapterLoader?: (bookId: string, chapterIndex: number) => Promise<ChapterData | undefined>;
  /** Optional RAG searcher override for testing. */
  ragSearcherOverride?: (
    query: string,
    options: { bookIds: string[]; topK: number; signal?: AbortSignal }
  ) => Promise<RagSearchResult[]>;
  /** Import a book downloaded from an external book-source plugin into the bookshelf. */
  onImportBook?: AgentBookImportHandler;
  /** Headlessly import a curated public web article URL (e.g. X Article / blog / paper) into the bookshelf. */
  onImportWebArticle?: AgentWebArticleImportHandler;
  /** Plugin enablement resolver; disabled plugins contribute no agent tools. */
  isPluginEnabled?: (pluginId: string) => boolean;
  scopeBookId: string | 'all' | 'none';
  activeBookId?: string;
  activeChapterIndex?: number;
  activeChapterTitle?: string;
  onOpenBook: (book: BookMeta, chapterIndex?: number, blockIndex?: number) => Promise<boolean>;
  onStartListening: (book: BookMeta, chapterIndex?: number) => Promise<AudioCommandResult>;
  onToggleAudioPlay: () => Promise<AudioCommandResult>;
  onSetAudioRate: (rate: number) => void;
  onSetEdgeVoice: (voiceId: string) => void;
  onSetAudioEngine?: (engine: 'edge' | 'local') => void;
  onSetLocalVoice?: (voiceId: string, lang?: LocalVoiceLang) => void;
  onSetSleepTimer: (minutes: SleepTimerOption) => void;
  onUpdateReaderSettings: (patch: Partial<ReaderSettings>) => void;
  onAnnotationsMutated: () => Promise<void>;
  currentConversationId?: string;
  askUserHandler?: AskUserHandler;
  grantStore?: ApprovalGrantStore;
  sessionId?: string;
}

export interface AgentRunResult {
  content: string;
  steps: AgentToolStep[];
  citations: RagSearchResult[];
  webSources: AgentWebSource[];
  actionsTaken: string[];
}

export const TOOL_LABELS: Record<string, string> = {
  list_library_books: '检视本地书库与进度',
  rag_search_library: '全书库检索',
  search_knowledge_providers: '检索已注册知识源',
  remember_reading_insight: '记录阅读记忆',
  forget_reading_insight: '遗忘阅读记忆',
  read_chapter_excerpt: '精读指定章节原文',
  get_book_overview: '梳理全书章节脉络',
  trace_term_in_book: '追踪人物与概念脉络',
  web_search: '联网搜索',
  web_fetch: '读取网页内容',
  search_book_source: '检索书源插件',
  download_book_from_source: '从书源下载并导入书架',
  import_article_to_library: '导入长文章到书架',
  lookup_plugin_dictionary: '调用词典插件查词',
  export_notes_via_plugin: '导出笔记到外部插件',
  render_plugin_card: '生成插件交互卡片',
  get_reading_analytics: '分析阅读时长与习惯',
  open_book_passage: '定位并打开阅读器原文',
  control_audiobook: '控制语音朗读',
  control_translation: '控制双语对照翻译',
  [AGENT_APP_TOOLS.listDesktopJobs]: '查看桌面任务',
  [AGENT_APP_TOOLS.enqueueDesktopWork]: '提交桌面任务',
  [AGENT_APP_TOOLS.clearCloudAudiobookPack]: '清除云端有声包',
  [AGENT_APP_TOOLS.webdavSyncStatus]: '查看 WebDAV 同步',
  update_reading_appearance: '调整排版与纸色',
  ask_user: '向用户确认选项',
  read_tool_artifact: '读取完整工具输出',
  search_past_conversations: '检索历史阅读对话',
  wiki_search_pages: '检索个人书库 Wiki',
  wiki_read_page: '阅读书库 Wiki 页面',
  wiki_write_page: '更新书库 Wiki 页面',
  wiki_flag_issue: '标记书库 Wiki 问题',
  wiki_list_index: '查看书库 Wiki 目录',
};

const MIN_LONG_FORM_EFFECTIVE_CHARS = 450;
const CJK_CHAR_RE = /[\u3400-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/;
export const X_PLAIN_STATUS_URL_RE = /^https:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com)\/[^/]+\/status\/\d+/i;

/**
 * Evaluates whether candidate text represents substantial long-form reading material
 * (e.g. an X Article, unrolled Thread, or full web essay) rather than a short tweet.
 * CJK characters carry 1.5x density weight so ~300 Chinese chars or ~450 Latin chars
 * of clean body text pass while standard <=280-char tweets are deterministically rejected.
 */
export function evaluateLongFormBodyText(raw: string): {
  effectiveChars: number;
  rawBodyChars: number;
  isSubstantial: boolean;
} {
  const stripped = String(raw || '')
    .replace(/```[a-z0-9_-]*\n?/gi, ' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/(^|\s)[@#][A-Za-z0-9_]{1,64}\b/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^[>\s#*-]+/gm, ' ')
    .replace(/[*_`~|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  let effectiveChars = 0;
  let rawBodyChars = 0;
  for (const ch of stripped) {
    if (/\s/.test(ch)) continue;
    rawBodyChars += 1;
    effectiveChars += CJK_CHAR_RE.test(ch) ? 1.5 : 1;
  }
  const rounded = Math.round(effectiveChars);
  return {
    effectiveChars: rounded,
    rawBodyChars,
    isSubstantial: rounded >= MIN_LONG_FORM_EFFECTIVE_CHARS,
  };
}

export function sanitizeArticleFileStem(title: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return cleaned || 'curated-article';
}

export function buildCuratedArticleMarkdown(params: {
  title: string;
  author?: string;
  sourceUrl?: string;
  contentKind: string;
  markdown: string;
}): string {
  const trimmedBody = params.markdown.trim();
  const hasLeadingTitle = /^#\s+\S/.test(trimmedBody);
  const headerLines: string[] = [];
  if (!hasLeadingTitle) {
    headerLines.push(`# ${params.title.trim()}`);
  }
  const metaLines: string[] = [];
  if (params.author?.trim()) {
    metaLines.push(`> Author: ${params.author.trim()}`);
  }
  if (params.sourceUrl?.trim()) {
    metaLines.push(`> Source: ${params.sourceUrl.trim()}`);
  }
  if (metaLines.length > 0) {
    headerLines.push(metaLines.join('\n'));
    headerLines.push('---');
  }
  if (headerLines.length === 0) return trimmedBody;
  return `${headerLines.join('\n\n')}\n\n${trimmedBody}\n`;
}

export function resolveBook(ctx: AgentRuntimeContext, bookIdOrQuery?: string): BookMeta | undefined {
  if (ctx.scopeBookId === 'none') return undefined;
  const visible = ctx.books.filter(b => !b.isPrivate && (ctx.scopeBookId === 'all' || b.id === ctx.scopeBookId));
  const query = bookIdOrQuery?.trim().toLowerCase();
  if (!query) return visible[0];
  const exact = visible.find(b => b.id === bookIdOrQuery || b.title.toLowerCase() === query);
  if (exact) return exact;
  const matches = visible.filter(b => b.title.toLowerCase().includes(query) || b.author.toLowerCase().includes(query));
  return matches.length === 1 ? matches[0] : undefined;
}

export function matchVoice(query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  return EDGE_NEURAL_VOICES.find(
    (v) =>
      v.name.toLowerCase().includes(q) ||
      v.badge.toLowerCase().includes(q) ||
      v.tagline.toLowerCase().includes(q) ||
      v.id.toLowerCase().includes(q) ||
      [v.name, v.badge, v.tagline].some((label) => localizeLabel(label).toLowerCase().includes(q))
  );
}

/**
 * Tools the reading agent can call: library search, and real app controls
 * for playback, translation, desktop jobs, cloud audiobook packs, and sync status.
 */
export function matchLocalVoice(query: string) {
  const q = query.trim().toLowerCase();
  if (!q) return undefined;
  return [...LOCAL_ZIPVOICE_VOICES, ...LOCAL_QWEN3_VOICES].find(
    (v) =>
      v.id.toLowerCase().includes(q) ||
      v.name.toLowerCase().includes(q) ||
      v.tagline.toLowerCase().includes(q) ||
      [v.name, v.tagline].some((label) => localizeLabel(label).toLowerCase().includes(q))
  );
}

