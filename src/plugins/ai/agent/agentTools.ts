import { localizeLabel, translate } from "../i18n";
import {
  chapterTitle,
  formatCharCount,
  formatDuration,
  getBookChapter,
  getBookTranslationPreferences,
  getDefaultTranslationPreferences,
  getLocalDateKey,
  getTtsSettings,
  isTauriApp,
  parsePlipUiSpec,
  queryKnowledgeProviders,
  READER_PAPER,
  READER_THEMES,
  saveAnnotation,
  saveBookTranslationPreferences,
  searchAllBooksText,
  type KnowledgeProviderContribution,
} from "../../../core/plugins/hostSdkCore";
import {
  composeAgentTools,
  deleteOfflineAudiobookPack,
  enqueueDesktopAudiobookPackJob,
  enqueueDesktopBookTranslationJob,
  fetchWebPageForAgent,
  getRecentSourceBookSearchBatch,
  getRememberedSourceBookHit,
  isCloudDriveConnected,
  isSourceBookFormatSupported,
  isUnfetchableRedirectUrl,
  listCloudOfflineAudiobookPacks,
  loadDesktopComputeJobs,
  nativeCloudLibraryStatus,
  rememberSourceBookHits,
  removeDesktopComputeJob,
  resolveAgentSourcePlugin,
  searchWebForAgent,
  translationLanguages,
  validateAgentPublicUrl,
  type AgentPluginToolHost,
  type AgentSourcePluginBridge,
  type AgentSourcePluginInfo,
  type AgentToolContribution,
  type TranslationLanguage,
} from "../../../core/plugins/hostAiSdk";
import type { DeclarativeCardRequest } from "../../../core/plugins/sourceProtocol";
import type { ToolSet } from "ai";
import { z } from "zod";
import type {
  RagSearchResult,
  ReaderSettings,
  ReadingMode,
} from "../../../types/book";
import { ragModelPassage } from "../ragEvidence";
import type { SleepTimerOption } from "../../../hooks/useAudiobook";
import {
  AGENT_APP_ERRORS,
  AGENT_APP_TOOLS,
  webdavStatusForAgent,
  planClearCloudAudiobookPack,
  planEnqueueDesktopWork,
  projectDesktopJob,
  selectVisibleDesktopJobs,
} from "../agentAppOperations";
import type { EvidenceStore } from "../evidenceStore";
import type { PlipStepTracer } from "../ragRuntime";
import {
  formatRetrievalCutNotice,
  rerankHitsWithOptionalNeural,
} from "../neuralReranker";
import { createRagSearcher, fuseRagResultSets, getRagIndexStats } from "../ragService";
import type { ApprovalGrantStore } from "../harness/approvalGrants";
import {
  askUserInputSchema,
  createAskUserRequest,
  formatAskUserToolResult,
  validateAskUserResponse,
  type AskUserHandler,
} from "../harness/askUser";
import {
  compactBatchedStringsWithBudget,
  type ToolArtifactStore,
} from "../harness/outputBudget";
import {
  resolveToolPolicy,
  type ToolApprovalHandler,
  type ToolPolicyEntry,
} from "../harness/toolPolicy";
import { createGuardedTool } from "../harness/toolLoopRunner";
import type { HarnessEvent, HarnessRuntimeState } from "../harness/types";
import {
  buildCuratedArticleMarkdown,
  evaluateLongFormBodyText,
  matchLocalVoice,
  matchVoice,
  resolveBook,
  sanitizeArticleFileStem,
  TOOL_LABELS,
  X_PLAIN_STATUS_URL_RE,
  type AgentRuntimeContext,
} from "./helpers";
import {
  buildBookOverviewSections,
  LONG_BOOK_HIERARCHY_THRESHOLD,
  planBookOverviewRanges,
  type BookOverviewChapterSample,
} from "./bookOverview";

export function buildAgentTools(
  ctx: AgentRuntimeContext,
  evidenceStore: EvidenceStore,
  actionsTaken: string[],
  toolResultNotes: string[],
  tracer: PlipStepTracer,
  harnessState: HarnessRuntimeState,
  inFlightFingerprints: Set<string>,
  emitEvent: (event: HarnessEvent) => void,
  pluginToolContributions: ReadonlyArray<AgentToolContribution<AgentPluginToolHost<ToolSet[string]>, ToolSet[string]>>,
  enabledSourcePlugins: readonly AgentSourcePluginInfo[],
  enabledKnowledgeProviders: ReadonlyArray<KnowledgeProviderContribution>,
  declarativeUiPlugins: readonly AgentSourcePluginInfo[],
  sourcePluginBridge: AgentSourcePluginBridge,
  isPrivateContext: boolean,
  webAccessAllowed: boolean,
  harnessOptions: {
    runId?: string;
    approvalHandler?: ToolApprovalHandler;
    executedWriteKeys?: Set<string>;
    toolPolicyOverrides?: Readonly<Record<string, ToolPolicyEntry>>;
    grantStore?: ApprovalGrantStore;
    sessionId?: string;
    artifactStore?: ToolArtifactStore;
    toolOutputMaxChars?: number;
    askUserHandler?: AskUserHandler;
  },
  signal?: AbortSignal
) {
  const visibleBooks = ctx.scopeBookId === 'none'
    ? []
    : ctx.books.filter(b => !b.isPrivate && (ctx.scopeBookId === 'all' || b.id === ctx.scopeBookId));
  const privateBookIds = new Set(ctx.books.filter((b) => b.isPrivate).map((b) => b.id));
  const isPluginEnabled = (pluginId: string) => ctx.isPluginEnabled?.(pluginId) ?? true;

  const visibleIds = new Set(visibleBooks.map(b => b.id));
  const visibleNotes = ctx.notesEnabled === false
    ? []
    : ctx.annotations.filter(a => visibleIds.has(a.bookId));

  const mergedPolicyOverrides: Record<string, Partial<ToolPolicyEntry>> = {
    search_knowledge_providers: {
      riskLevel: 'read',
      requiresApproval: false,
      idempotentWrite: false,
      description: '检索已注册知识源',
    },
    render_plugin_card: {
      riskLevel: 'read',
      requiresApproval: false,
      idempotentWrite: false,
      description: '生成插件交互卡片',
    },
    ...(harnessOptions.toolPolicyOverrides ?? {}),
  };
  const policyByToolName = new Map<string, ToolPolicyEntry>();

  const tool = <T extends z.ZodType>(
    fn: (args: z.infer<T>) => Promise<string>,
    spec: { name: string; description: string; schema: T }
  ) => {
    const policy = resolveToolPolicy(spec.name, mergedPolicyOverrides);
    policyByToolName.set(spec.name, policy);
    return createGuardedTool(fn, spec, {
      state: harnessState,
      inFlightFingerprints,
      emit: emitEvent,
      signal,
      runId: harnessOptions.runId,
      policy,
      approvalHandler: harnessOptions.approvalHandler,
      executedWriteKeys: harnessOptions.executedWriteKeys,
      grantStore: harnessOptions.grantStore,
      sessionId: harnessOptions.sessionId,
      artifactStore: harnessOptions.artifactStore,
      toolOutputMaxChars: harnessOptions.toolOutputMaxChars,
      formatError: (message) => translate("工具执行错误：{message}", { message }),
      tracer: {
        onStart: (name, args) => tracer.startTool(name, args),
        onEnd: (runId, output) => tracer.endTool(runId, output),
        onError: (runId, err) => tracer.errorTool(runId, err),
        onToolNote: (name, output) => {
          if (
            name !== 'rag_search_library'
            && name !== 'read_chapter_excerpt'
            && name !== 'search_knowledge_providers'
            && name !== 'web_search'
            && name !== 'web_fetch'
          ) {
            toolResultNotes.push(`[${name}] ${output.slice(0, 1200)}`);
          }
        },
      },
    });
  };

  const listLibraryBooks = tool(
    async () => {
      const ragStats = await getRagIndexStats();
      const ragMap = new Map(ragStats.books.map((r) => [r.bookId, r]));
      const items = visibleBooks.map((b) => {
        const rs = ragMap.get(b.id);
        return {
          book_id: b.id,
          title: b.title,
          author: b.author,
          format: b.format.toUpperCase(),
          chapters: b.totalChapters,
          chars: formatCharCount(b.totalChars),
          progress_percent: Math.round(b.progress.percent),
          current_chapter_index: b.progress.chapterIndex,
          current_chapter_title: b.toc[b.progress.chapterIndex]?.title ?? '',
          toc: b.toc.slice(0, 24).map((item, index) => ({
            chapter_index: index,
            title: item.title,
          })),
          reading_time: formatDuration(b.readingSeconds),
          rag_chunks: rs?.chunkCount ?? 0,
          rag_vectors: rs?.vectorCount ?? 0,
        };
      });
      return JSON.stringify({
        _summary: translate("已读取 {length} 本书 · {totalChunks} 段", { length: items.length, totalChunks: items.reduce((sum, b) => sum + b.rag_chunks, 0) }),
        total_books: items.length,
        books: items,
      });
    },
    {
      name: 'list_library_books',
      description: translate("列出用户本地书架的所有书籍、作者、章节数、阅读进度与 SQLite RAG 切片索引情况。仅当用户明确询问书架清单或阅读进度时调用。"),
      schema: z.object({}),
    }
  );

  const ragSearchLibrary = tool(
    async ({ query, alternate_query, book_id, top_k }) => {
      const book = book_id ? resolveBook(ctx, book_id) : undefined;
      if (book_id && !book) return JSON.stringify({ error: translate("未找到书籍") });
      const filterBookIds = book ? [book.id] : visibleBooks.map(b => b.id);
      const limit = top_k ?? 6;
      const candidateLimit = Math.min(24, Math.max(limit * 2, 12));

      const search = ctx.ragSearcherOverride
        ? (q: string) => ctx.ragSearcherOverride!(q, { bookIds: filterBookIds, topK: candidateLimit, signal })
        : createRagSearcher({
            bookIds: filterBookIds,
            topK: candidateLimit,
            aiSettings: ctx.aiSettings,
            signal,
          });

      const alt = alternate_query?.trim();
      const queries = alt && alt.toLowerCase() !== query.trim().toLowerCase()
        ? [query, alt]
        : [query];
      const hitSets = await Promise.all(
        queries.map(async (q) => {
          const runId = tracer.startRetriever(q);
          try {
            const found = await search(q);
            tracer.endRetriever(runId, found.length);
            return found;
          } catch (err) {
            tracer.errorRetriever(runId, err);
            throw err;
          }
        })
      );

      const fusedHits = fuseRagResultSets(
        hitSets.map((setHits, i) => ({ hits: setHits, weight: i === 0 ? 1.0 : 0.75 })),
        candidateLimit,
      );
      const { hits, diagnostics } = await rerankHitsWithOptionalNeural(query, fusedHits, {
        rerankConfig: ctx.aiSettings.rerankEnabled
          ? {
              enabled: true,
              baseUrl: ctx.aiSettings.rerankBaseUrl,
              apiKey: ctx.aiSettings.rerankApiKey,
              model: ctx.aiSettings.rerankModel,
              topK: limit,
            }
          : undefined,
        topK: limit,
        queryHints: alt ? [alt] : undefined,
        signal,
        isPrivateContext,
      });

      const references = hits.map((hit) => evidenceStore.addBookHit(hit));
      const passageBudget = Math.max(2400, Math.min(6000, limit * 650));
      const compactedPassages = compactBatchedStringsWithBudget(
        hits.map((h) => ragModelPassage(h, 1200)),
        passageBudget,
      ).items;
      const retrievalCutNotice = formatRetrievalCutNotice(diagnostics);

      const modeLabel = hits.some((h) => h.matchMode === 'hybrid')
        ? translate("综合匹配")
        : hits.some((h) => h.matchMode === 'vector')
        ? translate("智能匹配")
        : translate("关键词匹配");

      return JSON.stringify({
        _summary: translate("{modeLabel}找到 {length} 处相关内容", { modeLabel, length: hits.length }),
        query,
        ...(alt ? { alternate_query: alt } : {}),
        hit_count: hits.length,
        mode: modeLabel,
        rerank_outcome: diagnostics.outcome,
        ...(retrievalCutNotice ? { retrieval_cut_notice: retrievalCutNotice } : {}),
        passages: hits.map((h, i) => ({
          ref_index: references[i],
          book_id: h.bookId,
          book_title: h.bookTitle,
          chapter_index: h.chapterIndex,
          chapter_title: h.chapterTitle,
          block_start: h.blockStart,
          block_end: h.blockEnd,
          matched_block: h.source?.blockIndex,
          matched_offset: h.source?.startOffset,
          quote: h.source?.quote,
          score: h.score,
          match_mode: h.matchMode,
          content: compactedPassages[i] ?? ragModelPassage(h, 650),
        })),
      });
    },
    {
      name: 'rag_search_library',
      description:
        translate("仅在需要查找用户本地书架书籍原文时调用，返回所在章节和段落；普通问答、闲聊或实时联网查询不要调用此工具。"),
      schema: z.object({
        query: z.string().describe(translate("检索问题、概念或核心关键词")),
        alternate_query: z.string().optional().describe(
          "Optional translated query in the book's original language (e.g. English keywords when asking in Chinese about an English book) to improve cross-lingual recall."
        ),
        book_id: z.string().optional().describe(translate("可选，限定在某本书内检索")),
        top_k: z.number().int().min(1).max(12).optional().describe(translate("返回切片数量，默认 6")),
      }),
    }
  );

  const readChapterExcerpt = tool(
    async ({ book_id, chapter_index, start_block = 0, start_offset = 0, max_chars }) => {
      const book = resolveBook(ctx, book_id);
      if (!book) {
        return JSON.stringify({ _summary: translate("未找到书籍"), error: translate("书架上暂无可读取的书籍") });
      }
      const ch = await getBookChapter(book.id, chapter_index ?? book.progress.chapterIndex);
      if (!ch) {
        return JSON.stringify({ _summary: translate("章节不存在"), error: translate("目标章节不存在") });
      }
      const limit = Math.min(4800, Math.max(600, max_chars ?? 2400));
      if (start_block >= ch.blocks.length && (start_block || start_offset)) {
        return JSON.stringify({ error: translate("找不到指定章节或段落。") });
      }
      const initial = ch.blocks[start_block];
      if (start_offset && (!initial || !('text' in initial) || start_offset > initial.text.length)) {
        return JSON.stringify({ error: translate("找不到指定章节或段落。") });
      }
      let excerpt = '';
      let source: RagSearchResult['source'];
      let last = start_block;
      let next: { start_block: number; start_offset: number } | undefined;
      for (let index = start_block; index < ch.blocks.length; index++) {
        const block = ch.blocks[index];
        if (!('text' in block)) continue;
        const offset = index === start_block ? start_offset : 0;
        const remaining = block.text.slice(offset);
        if (!remaining.trim()) continue;
        const room = limit - excerpt.length - (excerpt ? 1 : 0);
        if (room < 2) {
          next = { start_block: index, start_offset: offset };
          break;
        }
        let end = Math.min(remaining.length, room);
        if (end < remaining.length && /[\uDC00-\uDFFF]/.test(remaining[end])) end--;
        const piece = remaining.slice(0, end);
        if (!source) {
          const quoteEnd = /[\uDC00-\uDFFF]/.test(piece.charAt(220)) ? 219 : 220;
          source = { blockIndex: index, startOffset: offset, quote: piece.slice(0, quoteEnd) };
        }
        excerpt += (excerpt ? '\n' : '') + piece;
        last = index;
        if (end < remaining.length) {
          next = { start_block: index, start_offset: offset + end };
          break;
        }
      }
      const chunkId = `excerpt:${book.id}:${ch.index}:${start_block}:${start_offset}:${excerpt.length}`;
      const refIndex = source
        ? evidenceStore.addBookHit({
            chunkId,
            bookId: book.id,
            bookTitle: book.title,
            chapterIndex: ch.index,
            chapterTitle: ch.title,
            blockStart: source.blockIndex,
            blockEnd: last,
            content: excerpt,
            snippet: source.quote,
            source,
            matchMode: 'excerpt',
            score: 0,
            bm25Score: 0,
            matchedTerms: [],
          })
        : undefined;
      return JSON.stringify({
        _summary: translate("精读《{title}》· {title2}", { title: book.title, title2: ch.title }),
        book_id: book.id,
        book_title: book.title,
        chapter_index: ch.index,
        chapter_title: ch.title,
        char_count: ch.charCount,
        block_start: source?.blockIndex,
        block_end: source ? last : undefined,
        next: next ?? null,
        ref_index: refIndex,
        excerpt,
      });
    },
    {
      name: 'read_chapter_excerpt',
      description: translate("读取指定书籍某一章节的正文内容，用于深度总结、出题、脉络拆解。"),
      schema: z.object({
        book_id: z.string().optional().describe(translate("目标书籍 ID 或书名")),
        chapter_index: z.number().int().min(0).optional().describe(translate("0-based 章节索引")),
        start_block: z.number().int().nonnegative().optional().describe(translate("从命中段落或上一页 next 指定的段落开始")),
        start_offset: z.number().int().nonnegative().optional().describe(translate("段内续读位置，使用上一页 next 返回的值")),
        max_chars: z.number().int().min(600).max(4800).optional().describe(translate("最多返回字符数")),
      }),
    }
  );

  const getReadingAnalytics = tool(
    async () => {
      if (!ctx.dailyStats) {
        return JSON.stringify({ _summary: translate("登录后可查看阅读统计。"), available: false });
      }
      const map = new Map(ctx.dailyStats.map((d) => [d.date, d.seconds]));
      const todayKey = getLocalDateKey();
      const todayMinutes = Math.floor((map.get(todayKey) ?? 0) / 60);
      let streak = 0;
      const d = new Date();
      for (let i = 0; i < 365; i++) {
        const k = getLocalDateKey(d);
        if ((map.get(k) ?? 0) >= 60) streak++;
        else if (i > 0) break;
        d.setDate(d.getDate() - 1);
      }
      const last7 = [];
      let weekSeconds = 0;
      for (let i = 6; i >= 0; i--) {
        const dd = new Date();
        dd.setDate(dd.getDate() - i);
        const k = getLocalDateKey(dd);
        const seconds = map.get(k) ?? 0;
        weekSeconds += seconds;
        last7.push({ date: k, minutes: Math.floor(seconds / 60) });
      }
      const weekMinutes = Math.floor(weekSeconds / 60);
      const totalSeconds = ctx.dailyStats.reduce((sum, day) => sum + day.seconds, 0);
      return JSON.stringify({
        _summary: translate("今日 {todayMinutes} 分 · 连续 {streak} 天 · 近7天 {weekMinutes} 分", { todayMinutes, streak, weekMinutes }),
        today_date: todayKey,
        today_minutes: todayMinutes,
        streak_days: streak,
        last_7_days_total_minutes: weekMinutes,
        total_reading_time: formatDuration(totalSeconds),
        total_books: visibleBooks.length,
        ...(ctx.notesEnabled === false ? {} : { total_annotations: visibleNotes.length }),
        last_7_days: last7,
      });
    },
    {
      name: 'get_reading_analytics',
      description: translate("获取今日阅读时长、连续打卡天数与近 7 天阅读趋势。"),
      schema: z.object({}),
    }
  );

  const openBookPassage = tool(
    async ({ book_id, chapter_index, block_index }) => {
      const book = resolveBook(ctx, book_id);
      if (!book) {
        return JSON.stringify({ _summary: translate("未找到书籍"), opened: false });
      }
      if (chapter_index !== undefined || block_index !== undefined) {
        const chapter = await getBookChapter(book.id, chapter_index ?? book.progress.chapterIndex);
        if (!chapter || (block_index !== undefined && block_index >= chapter.blocks.length)) {
          return JSON.stringify({ opened: false, error: translate("找不到指定章节或段落。") });
        }
      }
      if (!(await ctx.onOpenBook(book, chapter_index, block_index))) {
        return JSON.stringify({ opened: false, error: translate("无法加载书籍正文。") });
      }
      const loc =
        chapter_index !== undefined
          ? book.toc[chapter_index]?.title ?? chapterTitle(chapter_index)
          : translate("上次进度");
      actionsTaken.push(translate("已打开《{title}》· {loc}", { title: book.title, loc }));
      return JSON.stringify({
        _summary: translate("已跳转至《{title}》", { title: book.title }),
        opened: true,
        book_title: book.title,
        location: loc,
      });
    },
    {
      name: 'open_book_passage',
      description: translate("立即打开阅读器并跳转到指定书籍的某一章节和段落。"),
      schema: z.object({
        book_id: z.string().optional(),
        chapter_index: z.number().int().min(0).optional(),
        block_index: z.number().int().min(0).optional(),
      }),
    }
  );

  const controlAudiobook = tool(
    async ({ action, book_id, chapter_index, engine, voice_query, rate, sleep_minutes }) => {
      const ops: string[] = [];
      const book = action === 'play' ? resolveBook(ctx, book_id) : undefined;
      if (action === 'play' && !book) return JSON.stringify({ ok: false, error: translate("未找到书籍") });
      if (book && chapter_index !== undefined && !book.toc[chapter_index]) {
        return JSON.stringify({ ok: false, error: translate("找不到指定章节或段落。") });
      }
      if (engine && ctx.onSetAudioEngine) {
        ctx.onSetAudioEngine(engine);
        ops.push(engine === 'local' ? translate("切换为本地离线语音") : translate("切换为微软在线语音"));
      }
      if (voice_query) {
        const localVoice = engine === 'local' ? matchLocalVoice(voice_query) : undefined;
        const edgeVoice = engine === 'edge' ? matchVoice(voice_query) : undefined;
        const matchedLocal = localVoice ?? (!edgeVoice ? matchLocalVoice(voice_query) : undefined);
        const matchedEdge = edgeVoice ?? (!matchedLocal ? matchVoice(voice_query) : undefined);

        if (matchedLocal && ctx.onSetLocalVoice && (engine === 'local' || !matchedEdge)) {
          ctx.onSetAudioEngine?.('local');
          ctx.onSetLocalVoice(matchedLocal.id, matchedLocal.lang);
          ops.push(translate("离线人声→{name}", { name: localizeLabel(matchedLocal.name) }));
        } else if (matchedEdge) {
          if (engine !== 'local') ctx.onSetAudioEngine?.('edge');
          ctx.onSetEdgeVoice(matchedEdge.id);
          ops.push(translate("主播→{name}", { name: localizeLabel(matchedEdge.name) }));
        } else {
          return JSON.stringify({ ok: false, error: translate("找不到指定的主播。") });
        }
      }
      if (rate !== undefined) {
        const r = Math.min(3.0, Math.max(0.5, rate));
        ctx.onSetAudioRate(r);
        ops.push(translate("倍速→{r}x", { r }));
      }
      if (sleep_minutes !== undefined) {
        const allowed: SleepTimerOption[] = [0, -1, 10, 20, 30, 45, 60];
        const nearest = allowed.reduce(
          (a, b) => (Math.abs(b - sleep_minutes) < Math.abs(a - sleep_minutes) ? b : a),
          0 as SleepTimerOption
        );
        ctx.onSetSleepTimer(nearest);
        ops.push(
          nearest === -1 ? translate("定时→播完本章") : nearest === 0 ? translate("关闭定时") : translate("定时→{nearest}分", { nearest })
        );
      }
      const playback = action === 'toggle_pause' ? await ctx.onToggleAudioPlay()
        : book ? await ctx.onStartListening(book, chapter_index) : undefined;
      if (playback && 'error' in playback) {
        return JSON.stringify({ ok: false, error: playback.error, operations: ops });
      }
      if (playback) {
        ops.push(playback.status === 'paused' ? translate("已暂停朗读") : translate("正在朗读"));
      }
      const desc = ops.join(' · ') || translate("无变更");
      actionsTaken.push(translate("听书控制：{desc}", { desc }));
      return JSON.stringify({ _summary: desc, ok: true, operations: ops, playback_status: playback?.status });
    },
    {
      name: 'control_audiobook',
      description: translate("控制语音听书：播放指定书籍与章节、暂停/继续、切换在线或本地离线音色、调倍速、设睡前定时。"),
      schema: z.object({
        action: z.enum(['play', 'toggle_pause', 'configure']),
        book_id: z.string().optional(),
        chapter_index: z.number().int().min(0).optional(),
        engine: z.enum(['edge', 'local']).optional().describe("Voice mode: 'edge' for online voices or 'local' for offline voices"),
        voice_query: z.string().optional().describe(translate("音色或主播关键词，如 晓晓 / 云健 / 沉稳男声 / 温柔女声 / 英伦女声")),
        rate: z.number().min(0.5).max(3.0).optional().describe(translate("朗读倍速 0.5-3.0")),
        sleep_minutes: z.number().int().optional().describe(translate("定时分钟数 0/10/20/30/45/60 或 -1")),
      }),
    }
  );

  const controlTranslation = tool(
    async ({ book_id, visible, language }) => {
      const book = resolveBook(ctx, book_id ?? ctx.activeBookId);
      if (!book) return JSON.stringify({ ok: false, error: translate("未找到书籍") });
      const prev = await getBookTranslationPreferences(book.id);
      const nextLanguage: TranslationLanguage =
        language && language in translationLanguages
          ? (language as TranslationLanguage)
          : prev?.language ?? 'zh-CN';
      const nextVisible = visible ?? prev?.visible ?? true;
      await saveBookTranslationPreferences(book.id, {
        ...prev,
        language: nextLanguage,
        visible: nextVisible,
      });
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new Event('plip:library-synced'));
      }
      const langLabel = translationLanguages[nextLanguage];
      const summary = nextVisible
        ? translate("已开启《{title}》双语对照（{lang}）", { title: book.title, lang: langLabel })
        : translate("已关闭《{title}》双语对照", { title: book.title });
      actionsTaken.push(summary);
      return JSON.stringify({ _summary: summary, ok: true, book_title: book.title, visible: nextVisible, language: nextLanguage });
    },
    {
      name: 'control_translation',
      description: "Enable or disable bilingual translation for a book and optionally set its target language (zh-CN, zh-TW, en, ja, ko, fr, es, de).",
      schema: z.object({
        book_id: z.string().optional().describe(translate("目标书籍 ID 或书名")),
        visible: z.boolean().optional().describe("Whether to show bilingual translation"),
        language: z.enum(['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'fr', 'es', 'de']).optional().describe("Target translation language"),
      }),
    }
  );

  const appOpFailure = (code: string, extra?: Record<string, unknown>) => {
    const error = code === AGENT_APP_ERRORS.bookNotFound
      ? translate("未找到书籍")
      : code === AGENT_APP_ERRORS.ephemeralNotDesktop
        ? translate("网页内容不进入桌面任务。")
        : code === AGENT_APP_ERRORS.imageBook
          ? translate("图片书不能整书翻译。")
          : code === AGENT_APP_ERRORS.languageInvalid
            ? translate("不支持这个语言。")
            : code === AGENT_APP_ERRORS.packNotFound
              ? translate("没有可清除的桌面云端有声包。")
              : code === AGENT_APP_ERRORS.packAmbiguous
                ? translate("找到多个云端有声包，请指定其中一个。")
                : code === AGENT_APP_ERRORS.packInProgress
                  ? translate("这个有声包还在制作，还不能清除。")
                  : code === AGENT_APP_ERRORS.cloudClearUnavailable
                    ? translate("云端有声包只能在应用内清除。")
                    : code === AGENT_APP_ERRORS.jobsUnavailable
                      ? translate("无法读取桌面任务。")
                      : code === AGENT_APP_ERRORS.clearFailed
                        ? translate("清除云端有声包失败。")
                        : code === AGENT_APP_ERRORS.webdavStatusUnavailable
                          ? translate("无法读取 WebDAV 连接状态。")
                          : translate("提交桌面任务失败。");
    return JSON.stringify({ ok: false, code, error, ...extra });
  };

  const listDesktopJobs = tool(
    async ({ book_id }) => {
      const book = book_id ? resolveBook(ctx, book_id) : undefined;
      if (book_id && !book) return appOpFailure(AGENT_APP_ERRORS.bookNotFound);
      let jobs;
      try {
        jobs = (await loadDesktopComputeJobs()).jobs;
      } catch {
        return appOpFailure(AGENT_APP_ERRORS.jobsUnavailable);
      }
      const visible = selectVisibleDesktopJobs(jobs, visibleIds, visibleBooks, book?.id);
      const summary = visible.length
        ? translate("可见桌面任务 {count} 项。", { count: visible.length })
        : translate("当前没有可见的桌面任务。");
      return JSON.stringify({
        _summary: summary,
        ok: true,
        jobs: visible.map(projectDesktopJob),
      });
    },
    {
      name: AGENT_APP_TOOLS.listDesktopJobs,
      description: translate("列出当前可见书籍的桌面任务（整书翻译、离线有声包、字幕、视频下载）及其状态。不含私人书和网页内容。"),
      schema: z.object({
        book_id: z.string().optional().describe(translate("目标书籍 ID 或书名")),
      }),
    }
  );

  const enqueueDesktopWork = tool(
    async ({ kind, book_id, language }) => {
      const book = resolveBook(ctx, book_id ?? ctx.activeBookId);
      const [bookPrefs, defaults, tts] = book
        ? await Promise.all([
            getBookTranslationPreferences(book.id),
            getDefaultTranslationPreferences(),
            getTtsSettings(),
          ])
        : [undefined, undefined, undefined];
      const plan = planEnqueueDesktopWork({
        kind,
        book: book
          ? {
              id: book.id,
              title: book.title,
              format: book.format,
              localComicArchive: book.localComicArchive,
              totalChapters: book.totalChapters,
            }
          : null,
        language,
        savedTranslationEngine: defaults?.engine,
        savedBookLanguage: bookPrefs?.language,
        savedDefaultLanguage: defaults?.language,
        savedTts: tts
          ? {
              engine: tts.engine,
              edgeVoice: tts.edgeVoice,
              localVoice: tts.localVoice,
              localEnglishVoice: tts.localEnglishVoice,
            }
          : undefined,
      });
      if (!plan.ok) return appOpFailure(plan.code);
      try {
        const job = plan.kind === 'book_translation'
          ? await enqueueDesktopBookTranslationJob(plan.params)
          : await enqueueDesktopAudiobookPackJob(plan.params);
        const summary = plan.kind === 'book_translation'
          ? translate("已把《{title}》的整书翻译交给桌面。", { title: plan.params.bookTitle })
          : translate("已把《{title}》的离线有声包交给桌面。", { title: plan.params.bookTitle });
        actionsTaken.push(summary);
        return JSON.stringify({
          _summary: summary,
          ok: true,
          runs_on: plan.runsOn,
          job: projectDesktopJob(job),
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : '';
        if (message === 'Image books are not translated') {
          return appOpFailure(AGENT_APP_ERRORS.imageBook);
        }
        return appOpFailure(AGENT_APP_ERRORS.enqueueFailed);
      }
    },
    {
      name: AGENT_APP_TOOLS.enqueueDesktopWork,
      description: translate("把整书翻译或离线有声包交给桌面执行，使用已保存的引擎和音色，不在这台手机上运行本地模型。私人书、网页内容，以及图片书的翻译会被拒绝。"),
      schema: z.object({
        kind: z.enum(['book_translation', 'book_audiobook']).describe("book_translation queues a whole-book translation; book_audiobook queues an offline audiobook pack. The saved engine is used either way."),
        book_id: z.string().optional().describe(translate("目标书籍 ID 或书名")),
        language: z.enum(['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'fr', 'es', 'de']).optional().describe("Translation target, or audiobook narration language. Omit to use the saved translation language, or the original text for an audiobook."),
      }),
    }
  );

  const clearCloudAudiobookPack = tool(
    async ({ pack_id, book_id }) => {
      const book = book_id ? resolveBook(ctx, book_id) : undefined;
      if (book_id && !book) return appOpFailure(AGENT_APP_ERRORS.bookNotFound);
      let cloudPacks: Awaited<ReturnType<typeof listCloudOfflineAudiobookPacks>> = [];
      let jobs: Awaited<ReturnType<typeof loadDesktopComputeJobs>>['jobs'] = [];
      if (isTauriApp()) {
        try {
          [cloudPacks, jobs] = await Promise.all([
            listCloudOfflineAudiobookPacks(book?.id),
            loadDesktopComputeJobs().then((store) => store.jobs),
          ]);
        } catch {
          return appOpFailure(AGENT_APP_ERRORS.clearFailed);
        }
      }
      const plan = planClearCloudAudiobookPack({
        packId: pack_id,
        bookId: book?.id,
        canDeleteCloud: isTauriApp(),
        cloudPacks,
        jobs,
        visibleBookIds: visibleIds,
      });
      if (!plan.ok) return appOpFailure(plan.code, plan.packs ? { packs: plan.packs } : undefined);
      try {
        await deleteOfflineAudiobookPack(plan.packId, true);
        let jobRemoved = false;
        if (plan.jobId) {
          jobRemoved = await removeDesktopComputeJob(plan.jobId);
        }
        const summary = translate("已清除《{title}》的云端有声包。", { title: plan.bookTitle || book?.title || '' });
        actionsTaken.push(summary);
        return JSON.stringify({
          _summary: summary,
          ok: true,
          pack_id: plan.packId,
          book_id: plan.bookId,
          deleted_cloud: plan.deleteCloud,
          job_removed: jobRemoved,
        });
      } catch {
        return appOpFailure(AGENT_APP_ERRORS.clearFailed);
      }
    },
    {
      name: AGENT_APP_TOOLS.clearCloudAudiobookPack,
      description: translate("清除一个桌面生成的云端有声包的清单和章节音频。一次只清一个。不删除整书翻译，也不清除仍在制作中的包。"),
      schema: z.object({
        pack_id: z.string().optional().describe("Cloud audiobook pack id. Required when the book has more than one pack."),
        book_id: z.string().optional().describe(translate("目标书籍 ID 或书名")),
      }),
    }
  );

  const webdavSyncStatus = tool(
    async () => {
      try {
        const status = webdavStatusForAgent(await nativeCloudLibraryStatus());
        const summary = !status.ok
          ? translate("无法读取 WebDAV 连接状态。")
          : status.connected
            ? status.account
              ? translate("WebDAV 已连接（{account}）。", { account: status.account })
              : translate("WebDAV 已连接。")
            : translate("WebDAV 未连接。");
        return JSON.stringify({ _summary: summary, ...status });
      } catch {
        const status = webdavStatusForAgent({ unavailable: true });
        return JSON.stringify({
          _summary: translate("无法读取 WebDAV 连接状态。"),
          ...status,
        });
      }
    },
    {
      name: AGENT_APP_TOOLS.webdavSyncStatus,
      description: translate("报告 WebDAV 是否已连接。不登录、不断开，也不读取密码。"),
      schema: z.object({}),
    }
  );

  const traceTermInBook = tool(
    async ({ term, book_id, max_hits }) => {
      const book = resolveBook(ctx, book_id ?? ctx.activeBookId);
      if (!book) return JSON.stringify({ _summary: translate("未找到书籍"), error: translate("书架上暂无可读取的书籍") });
      const needle = term.trim();
      if (!needle) return JSON.stringify({ error: "Empty term" });
      const lower = needle.toLowerCase();
      const cap = Math.min(20, Math.max(4, max_hits ?? 12));
      const total = Math.max(1, book.totalChapters);

      // Scan chapters in chronological order to capture first appearance + progression.
      const chapterMatches: Array<{
        ref_index: number;
        chapter_index: number;
        chapter_title: string;
        block_index: number;
        excerpt: string;
      }> = [];

      if (isTauriApp()) {
        signal?.throwIfAborted();
        const nativeLimit = Math.min(200, Math.max(cap * 4, cap));
        const rawHits = await searchAllBooksText(needle, nativeLimit, [book.id], signal);
        signal?.throwIfAborted();
        const perChapterLimit = total > 1 ? 2 : cap;
        const perChapterCounts = new Map<number, number>();
        const quoteLen = Math.max(needle.length, 48);

        for (const raw of rawHits) {
          if (chapterMatches.length >= cap) break;
          const usedInChapter = perChapterCounts.get(raw.chapterIndex) ?? 0;
          if (usedInChapter >= perChapterLimit) continue;
          perChapterCounts.set(raw.chapterIndex, usedInChapter + 1);

          const hasSyntheticLeadingEllipsis = raw.textOffset > 24 && raw.snippet.startsWith('…');
          const clean = (hasSyntheticLeadingEllipsis ? raw.snippet.slice(1) : raw.snippet).replace(/…$/, '');
          // Native `find_search_match` places exactly 24 characters before the match
          // whenever a synthetic leading ellipsis is emitted, or starts at UTF-16 offset 0 otherwise.
          const fromMatch = hasSyntheticLeadingEllipsis
            ? Array.from(clean).slice(24).join('')
            : clean.slice(raw.textOffset);
          let quoteEnd = Math.min(fromMatch.length, quoteLen);
          if (quoteEnd < fromMatch.length && /[\uDC00-\uDFFF]/.test(fromMatch[quoteEnd]!)) {
            quoteEnd -= 1;
          }
          const quote = fromMatch.slice(0, quoteEnd) || needle;
          const excerpt = raw.snippet.trim();
          const chunkId = `xray:${book.id}:${raw.chapterIndex}:${raw.blockIndex}:${raw.textOffset}`;
          const hit: RagSearchResult = {
            chunkId,
            bookId: book.id,
            bookTitle: book.title,
            chapterIndex: raw.chapterIndex,
            chapterTitle: raw.chapterTitle,
            blockStart: raw.blockIndex,
            blockEnd: raw.blockIndex,
            content: clean.slice(0, 650),
            snippet: excerpt,
            source: {
              blockIndex: raw.blockIndex,
              startOffset: raw.textOffset,
              quote,
            },
            matchMode: 'xray',
            score: 1,
            bm25Score: 1,
            matchedTerms: [needle],
          };
          const ref = evidenceStore.addBookHit(hit);
          chapterMatches.push({
            ref_index: ref,
            chapter_index: raw.chapterIndex,
            chapter_title: raw.chapterTitle,
            block_index: raw.blockIndex,
            excerpt,
          });
        }
      } else {
        const batchSize = 8;
        for (let start = 0; start < total && chapterMatches.length < cap; start += batchSize) {
          signal?.throwIfAborted();
          const indices = Array.from({ length: Math.min(batchSize, total - start) }, (_, i) => start + i);
          const chapters = await Promise.all(indices.map((idx) => getBookChapter(book.id, idx)));
          for (const ch of chapters) {
            if (!ch || chapterMatches.length >= cap) continue;
            let hitsInChapter = 0;
            for (let bi = 0; bi < ch.blocks.length; bi++) {
              const block = ch.blocks[bi];
              if (!('text' in block)) continue;
              const pos = block.text.toLowerCase().indexOf(lower);
              if (pos < 0) continue;
              const snippetStart = Math.max(0, pos - 90);
              const snippetEnd = Math.min(block.text.length, pos + needle.length + 170);
              const excerpt = block.text.slice(snippetStart, snippetEnd).trim();
              const chunkId = `xray:${book.id}:${ch.index}:${bi}:${pos}`;
              const hit: RagSearchResult = {
                chunkId,
                bookId: book.id,
                bookTitle: book.title,
                chapterIndex: ch.index,
                chapterTitle: ch.title,
                blockStart: bi,
                blockEnd: bi,
                content: block.text.slice(0, 650),
                snippet: excerpt,
                source: {
                  blockIndex: bi,
                  startOffset: pos,
                  quote: block.text.slice(pos, Math.min(block.text.length, pos + Math.max(needle.length, 48))),
                },
                matchMode: 'xray',
                score: 1,
                bm25Score: 1,
                matchedTerms: [needle],
              };
              const ref = evidenceStore.addBookHit(hit);
              chapterMatches.push({
                ref_index: ref,
                chapter_index: ch.index,
                chapter_title: ch.title,
                block_index: bi,
                excerpt,
              });
              hitsInChapter++;
              if (hitsInChapter >= 2 || chapterMatches.length >= cap) break;
            }
          }
        }
      }

      return JSON.stringify({
        _summary: translate("在《{title}》中找到「{term}」{count} 处出场", {
          title: book.title,
          term: needle,
          count: chapterMatches.length,
        }),
        book_id: book.id,
        book_title: book.title,
        term: needle,
        total_found: chapterMatches.length,
        timeline: chapterMatches,
      });
    },
    {
      name: 'trace_term_in_book',
      description:
        "X-Ray tool: chronologically trace every key appearance of a character name, concept, or term across all chapters of a book with clickable citations.",
      schema: z.object({
        term: z.string().describe("Character name, concept, or keyword to trace chronologically"),
        book_id: z.string().optional().describe(translate("目标书籍 ID 或书名")),
        max_hits: z.number().int().min(4).max(20).optional().describe("Maximum chronological occurrences to return, default 12"),
      }),
    }
  );

  const updateReadingAppearance = tool(
    async ({ font_size, theme, reading_mode }) => {
      const patch: Partial<ReaderSettings> = {};
      const changes: string[] = [];
      if (font_size !== undefined) {
        const fs = Math.min(22, Math.max(12, Math.round(font_size)));
        patch.fontSize = fs;
        changes.push(translate("字号 {fs}px", { fs }));
      }
      if (theme) {
        patch.theme = theme;
        changes.push(translate("纸色 {value1}", { value1: translate(READER_PAPER[theme].label) }));
      }
      if (reading_mode) {
        patch.readingMode = reading_mode as ReadingMode;
        const modeNames: Record<ReadingMode, string> = {
          scroll: translate("上下滚动"),
          paged: translate("单页翻页"),
          dual: translate("桌面双栏"),
        };
        changes.push(translate("模式 {value1}", { value1: modeNames[reading_mode as ReadingMode] ?? reading_mode }));
      }
      if (Object.keys(patch).length > 0) {
        ctx.onUpdateReaderSettings(patch);
        actionsTaken.push(translate("界面已更新：{value1}", { value1: changes.join(' · ') }));
      }
      const summary = changes.join(' · ') || translate("无变更");
      return JSON.stringify({ _summary: summary, updated: changes.length > 0, changes });
    },
    {
      name: 'update_reading_appearance',
      description: translate("调整阅读页的字号（12–36px）、背景色或翻页模式。"),
      schema: z.object({
        font_size: z.number().int().min(12).max(36).optional(),
        theme: z.enum(READER_THEMES).optional(),
        reading_mode: z.enum(['scroll', 'paged', 'dual']).optional(),
      }),
    }
  );

  const loadChapter = ctx.chapterLoader ?? getBookChapter;

  const getBookOverview = tool(
    async ({ book_id, max_chapters }) => {
      const book = resolveBook(ctx, book_id);
      if (!book) {
        return JSON.stringify({ _summary: translate("未找到书籍"), error: translate("书架上暂无可读取的书籍") });
      }
      const availableCount = Math.max(1, book.totalChapters, book.toc.length);
      const sampleCap = Math.min(20, Math.max(4, max_chapters ?? 12));
      const isLongBook = availableCount > LONG_BOOK_HIERARCHY_THRESHOLD;
      const plannedRanges = isLongBook ? planBookOverviewRanges(book) : [];

      const indices: number[] = [];
      if (availableCount <= sampleCap) {
        for (let i = 0; i < availableCount; i++) indices.push(i);
      } else if (isLongBook && plannedRanges.length > 0) {
        const picked = new Set<number>();
        for (const range of plannedRanges) {
          if (picked.size >= sampleCap) break;
          picked.add(range.start);
        }
        const currentIdx = Math.max(0, Math.min(availableCount - 1, book.progress?.chapterIndex ?? 0));
        if (picked.size < sampleCap) picked.add(currentIdx);
        if (picked.size < sampleCap) picked.add(availableCount - 1);
        for (let s = 0; s < sampleCap && picked.size < sampleCap; s += 1) {
          const idx = Math.round((s * (availableCount - 1)) / Math.max(1, sampleCap - 1));
          picked.add(idx);
        }
        indices.push(...Array.from(picked).sort((a, b) => a - b));
      } else {
        for (let s = 0; s < sampleCap; s++) {
          const idx = Math.round((s * (availableCount - 1)) / (sampleCap - 1));
          if (!indices.includes(idx)) indices.push(idx);
        }
      }

      const sampled = await Promise.all(
        indices.map(async (idx): Promise<BookOverviewChapterSample | null> => {
          const ch = await loadChapter(book.id, idx);
          if (!ch) return null;
          let lead = '';
          for (const block of ch.blocks) {
            if (!('text' in block)) continue;
            const trimmed = block.text.trim();
            if (!trimmed) continue;
            lead += (lead ? ' ' : '') + trimmed;
            if (lead.length >= 200) break;
          }
          return {
            chapter_index: ch.index,
            chapter_title: ch.title,
            char_count: ch.charCount,
            opening: lead.slice(0, 200),
          };
        })
      );
      const chapters = sampled.filter((item): item is BookOverviewChapterSample => item !== null);
      const sampledByIndex = new Map<number, BookOverviewChapterSample>(
        chapters.map((ch) => [ch.chapter_index, ch]),
      );
      const sections = isLongBook ? buildBookOverviewSections(book, sampledByIndex) : [];

      return JSON.stringify({
        _summary: translate("已梳理《{title}》{count} 个章节脉络", { title: book.title, count: chapters.length }),
        book_id: book.id,
        book_title: book.title,
        author: book.author,
        total_chapters: book.totalChapters,
        chapters,
        ...(sections.length > 0
          ? {
              sections,
              navigation_hint:
                'Long book hierarchical outline: inspect `sections` to locate the relevant chapter range, then call `read_chapter_excerpt` with exact `chapter_index` values to drill down.',
            }
          : {}),
      });
    },
    {
      name: 'get_book_overview',
      description:
        "Inspect a book's chapter structure and brief opening excerpts across chapters for macro summaries, argument arcs, or reading recaps. For long books (>16 chapters), also returns a hierarchical `sections` outline (ranges, progress, lead titles/openings) to guide drilling down with `read_chapter_excerpt`.",
      schema: z.object({
        book_id: z.string().optional().describe(translate("目标书籍 ID 或书名")),
        max_chapters: z.number().int().min(4).max(20).optional().describe("Maximum chapters to sample, default 12."),
      }),
    }
  );

  const webSearch = tool(
    async ({ query, max_results, topic, language }) => {
      if (!webAccessAllowed || isPrivateContext) {
        return JSON.stringify({
          ok: false,
          error: isPrivateContext
            ? translate("私密书籍上下文已禁用联网搜索。")
            : translate("联网搜索未开启。"),
        });
      }
      const response = await searchWebForAgent(
        {
          query,
          maxResults: max_results ?? 5,
          topic: topic ?? 'general',
          language: language ?? 'auto',
          provider: ctx.aiSettings.webSearchProvider ?? 'auto',
          apiKey: ctx.aiSettings.webSearchApiKey,
          baseUrl: ctx.aiSettings.webSearchBaseUrl,
          signal,
        },
        ctx.webTransport,
      );
      const formatted = response.results.map((item) => {
        const idx = evidenceStore.addWebSource(item);
        const fetchable = !isUnfetchableRedirectUrl(item.url);
        return {
          web_ref: `W${idx}`,
          title: item.title,
          url: item.url,
          site_name: item.siteName ?? null,
          published_at: item.publishedAt ?? null,
          snippet: item.snippet,
          ...(fetchable ? {} : { fetchable: false }),
        };
      });
      return JSON.stringify({
        _summary: formatted.length > 0
          ? translate("联网搜索找到 {count} 条结果", { count: formatted.length })
          : translate("联网搜索未找到相关结果"),
        ok: true,
        query: response.query,
        provider: response.provider,
        result_count: formatted.length,
        untrusted_web_content: true,
        results: formatted,
        ...(response.warnings.length > 0 ? { warnings: response.warnings.slice(0, 3) } : {}),
      });
    },
    {
      name: 'web_search',
      description: translate("联网搜索公开信息、实时资讯、书目资料、作者生平或书库外知识，返回带可验证来源编号 [W1]、[W2] 及精选摘录的搜索结果。若摘录已足够回答，可直接作答，无需再调用 web_fetch；请勿对 fetchable 为 false 的聚合跳转链接调用 web_fetch。"),
      schema: z.object({
        query: z.string().describe(translate("要搜索的关键词或问题")),
        max_results: z.number().int().min(1).max(10).optional().describe(translate("返回结果条数，默认 5")),
        topic: z.enum(['general', 'news', 'encyclopedia']).optional().describe("Optional search focus: general (mixed), news (recent events), or encyclopedia (concepts/authors/books)."),
        language: z.enum(['auto', 'zh', 'en', 'ja']).optional().describe("Optional language preference for results, default auto."),
      }),
    }
  );

  const webFetch = tool(
    async ({ url, start_char, max_chars }) => {
      if (!webAccessAllowed || isPrivateContext) {
        return JSON.stringify({
          ok: false,
          error: isPrivateContext
            ? translate("私密书籍上下文已禁用网页读取。")
            : translate("联网搜索未开启。"),
        });
      }
      const page = await fetchWebPageForAgent(
        {
          url,
          startChar: start_char ?? 0,
          maxChars: max_chars ?? 4500,
          signal,
        },
        ctx.webTransport,
      );
      const idx = evidenceStore.addWebSource({
        url: page.url,
        title: page.title,
        snippet: page.snippet,
        siteName: page.siteName,
        publishedAt: page.publishedAt,
        fetched: true,
      });
      return JSON.stringify({
        _summary: translate("已读取网页「{title}」", { title: page.title.slice(0, 36) }),
        ok: true,
        web_ref: `W${idx}`,
        url: page.url,
        title: page.title,
        author: page.author ?? null,
        site_name: page.siteName ?? null,
        published_at: page.publishedAt ?? null,
        content_type: page.contentType,
        start_char: page.startChar,
        total_chars: page.totalChars,
        next_char: page.nextChar,
        untrusted_web_content: true,
        content: page.content,
      });
    },
    {
      name: 'web_fetch',
      description: translate("抓取并提取指定公开 http(s) 网页的正文内容，用于精读搜索结果或用户提供的链接。支持通过 start_char / next_char 续读长网页。"),
      schema: z.object({
        url: z.string().describe(translate("要读取的公开 http:// 或 https:// 网页链接")),
        start_char: z.number().int().nonnegative().optional().describe(translate("续读起始字符位置，使用上一次返回的 next_char")),
        max_chars: z.number().int().min(800).max(12000).optional().describe(translate("单次最多返回字符数，默认 4500")),
      }),
    }
  );

  const formatPluginList = (items: readonly AgentSourcePluginInfo[]) =>
    items.map((p) => `${p.name} (${p.id})`).join('、');

  const shelfBookKeySet = new Set<string>();
  for (const b of ctx.books) {
    if (b.isPrivate) continue;
    const t = b.title.trim().toLowerCase();
    const a = (b.author ?? '').trim().toLowerCase();
    if (t) {
      shelfBookKeySet.add(`${t}|${a}`);
      shelfBookKeySet.add(`${t}|`);
    }
  }

  const searchBookSource = tool(
    async ({ plugin_id, query, page }) => {
      if (isPrivateContext) {
        return JSON.stringify({ ok: false, error: translate("私密书籍上下文已禁用外部插件调用。") });
      }
      const resolvedPlugin = resolveAgentSourcePlugin(enabledSourcePlugins, plugin_id, 'book-search');
      if (!resolvedPlugin.ok) {
        const msg = resolvedPlugin.reason === 'none'
          ? translate("当前未安装或未启用支持搜书的外部书源插件。")
          : resolvedPlugin.reason === 'ambiguous'
          ? translate("已启用多个书源插件，请通过 plugin_id 指定：{list}", { list: formatPluginList(resolvedPlugin.candidates) })
          : translate("未找到匹配的书源插件「{id}」，当前可用：{list}", { id: plugin_id ?? '', list: formatPluginList(resolvedPlugin.candidates) });
        return JSON.stringify({ ok: false, error: msg });
      }
      const plugin = resolvedPlugin.plugin;
      const result = await sourcePluginBridge.searchBooks({
        pluginId: plugin.id,
        query,
        page: page ?? 1,
      });
      rememberSourceBookHits(plugin.id, result.pluginName || plugin.name, result.items, result.site, query);

      const formatted = result.items.slice(0, 10).map((item, idx) => {
        const t = (item.title ?? '').trim().toLowerCase();
        const a = (item.author ?? '').trim().toLowerCase();
        const alreadyInLibrary = Boolean(t && (shelfBookKeySet.has(`${t}|${a}`) || shelfBookKeySet.has(`${t}|`)));
        return {
          index: idx + 1,
          plugin_id: plugin.id,
          external_id: item.externalId,
          title: item.title,
          author: item.author ?? null,
          format: item.ext ? item.ext.replace(/^\.+/, '').toUpperCase() : null,
          size: item.sizeText ?? null,
          format_supported: isSourceBookFormatSupported(item),
          already_in_library: alreadyInLibrary,
        };
      });

      return JSON.stringify({
        _summary: formatted.length > 0
          ? translate("在「{name}」找到 {count} 本相关书籍", { name: result.pluginName || plugin.name, count: formatted.length })
          : translate("在「{name}」未找到相关书籍", { name: result.pluginName || plugin.name }),
        ok: true,
        plugin_id: plugin.id,
        plugin_name: result.pluginName || plugin.name,
        can_download: Boolean(plugin.hasBookDownload && ctx.onImportBook),
        query,
        page: page ?? 1,
        has_next: result.hasNext,
        total_pages: result.totalPages ?? null,
        results: formatted,
      });
    },
    {
      name: 'search_book_source',
      description: translate("调用用户已安装的外部书源插件（如已启用的电子书搜索插件）搜索书籍，返回带 external_id、格式、体积与是否已在书架的真实候选列表。当用户要求在某书源插件中找书或下载书时直接调用。"),
      schema: z.object({
        query: z.string().describe(translate("书名、作者名或 ISBN")),
        plugin_id: z.string().optional().describe(translate("可选，书源插件 ID 或名称；仅启用一个书源插件时可省略")),
        page: z.number().int().min(1).max(10).optional().describe(translate("页码，默认 1")),
      }),
    }
  );

  const downloadBookFromSource = tool(
    async ({ plugin_id, external_id, result_index }) => {
      if (isPrivateContext) {
        return JSON.stringify({ ok: false, error: translate("私密书籍上下文已禁用外部插件调用。") });
      }
      if (!ctx.onImportBook) {
        return JSON.stringify({ ok: false, error: translate("当前页面暂不支持自动导入书架。") });
      }
      const resolvedPlugin = resolveAgentSourcePlugin(enabledSourcePlugins, plugin_id, 'book-download');
      if (!resolvedPlugin.ok) {
        const msg = resolvedPlugin.reason === 'none'
          ? translate("当前未启用支持下载的外部书源插件。")
          : resolvedPlugin.reason === 'ambiguous'
          ? translate("已启用多个支持下载的书源插件，请通过 plugin_id 指定：{list}", { list: formatPluginList(resolvedPlugin.candidates) })
          : translate("未找到支持下载的书源插件「{id}」，当前可用：{list}", { id: plugin_id ?? '', list: formatPluginList(resolvedPlugin.candidates) });
        return JSON.stringify({ ok: false, error: msg });
      }
      const plugin = resolvedPlugin.plugin;
      let cached = external_id ? getRememberedSourceBookHit(plugin.id, external_id) : undefined;
      if (!cached) {
        const recentBatch = getRecentSourceBookSearchBatch();
        if (recentBatch && recentBatch.pluginId === plugin.id) {
          const idx = result_index ?? (/^[1-9]\d?$/.test(external_id?.trim() ?? '') ? Number(external_id!.trim()) : 0);
          const matchedItem = idx >= 1 ? recentBatch.items[idx - 1] : undefined;
          if (matchedItem) {
            cached = {
              pluginId: recentBatch.pluginId,
              pluginName: recentBatch.pluginName,
              site: recentBatch.site,
              item: matchedItem,
            };
          }
        }
      }
      if (!cached) {
        return JSON.stringify({
          ok: false,
          error: translate("未在当前会话搜索缓存中找到该条目（external_id 无效或已过期），请先调用 search_book_source 搜索获取最新 external_id 后再下载。"),
        });
      }
      const downloaded = await sourcePluginBridge.downloadAndImportBook({
        pluginId: plugin.id,
        item: cached.item,
        site: cached.site,
        onImportBook: ctx.onImportBook,
        signal,
      });
      if (!downloaded.ok) {
        return JSON.stringify({
          ok: false,
          error_code: downloaded.errorCode,
          error: downloaded.message,
        });
      }
      const summary = translate("已从「{plugin}」下载并导入《{title}》到书架", {
        plugin: cached.pluginName || plugin.name,
        title: downloaded.title,
      });
      actionsTaken.push(summary);
      return JSON.stringify({
        _summary: summary,
        ok: true,
        plugin_id: plugin.id,
        plugin_name: cached.pluginName || plugin.name,
        title: downloaded.title,
        author: downloaded.author ?? null,
        file_name: downloaded.fileName,
      });
    },
    {
      name: 'download_book_from_source',
      description: translate("通过用户已安装的外部书源插件下载指定条目并直接导入本地书架。external_id 必须来自本会话 search_book_source 返回的真实结果（也可结合 result_index 引用最近一次搜索的序号）；请优先选择 format_supported 为 true 且符合用户要求的版本。"),
      schema: z.object({
        external_id: z.string().optional().describe(translate("search_book_source 返回的准确 external_id")),
        result_index: z.number().int().min(1).max(10).optional().describe(translate("可选，最近一次书源搜索结果的 1-based 序号")),
        plugin_id: z.string().optional().describe(translate("可选，书源插件 ID 或名称；仅启用一个支持下载的书源插件时可省略")),
        title: z.string().optional().describe(translate("可选，用于执行时间线展示的书名")),
      }),
    }
  );

  const lookupPluginDictionary = tool(
    async ({ term, plugin_id, source_language, target_language }) => {
      if (isPrivateContext) {
        return JSON.stringify({ ok: false, error: translate("私密书籍上下文已禁用外部插件调用。") });
      }
      const resolvedPlugin = resolveAgentSourcePlugin(enabledSourcePlugins, plugin_id, 'dictionary-lookup');
      if (!resolvedPlugin.ok) {
        const msg = resolvedPlugin.reason === 'none'
          ? translate("当前未启用外部词典插件。")
          : resolvedPlugin.reason === 'ambiguous'
          ? translate("已启用多个词典插件，请指定 plugin_id：{list}", { list: formatPluginList(resolvedPlugin.candidates) })
          : translate("未找到词典插件「{id}」，当前可用：{list}", { id: plugin_id ?? '', list: formatPluginList(resolvedPlugin.candidates) });
        return JSON.stringify({ ok: false, error: msg });
      }
      const plugin = resolvedPlugin.plugin;
      const entry = await sourcePluginBridge.lookupDictionary({
        pluginId: plugin.id,
        term,
        sourceLanguage: source_language ?? 'auto',
        targetLanguage: target_language ?? 'zh-CN',
      });
      if (!entry) {
        return JSON.stringify({
          _summary: translate("词典「{name}」未查到「{term}」", { name: plugin.name, term }),
          ok: true,
          found: false,
          plugin_name: plugin.name,
          term,
        });
      }
      return JSON.stringify({
        _summary: translate("已在「{name}」查到「{term}」释义", { name: plugin.name, term }),
        ok: true,
        found: true,
        plugin_name: plugin.name,
        term,
        phonetic: entry.phonetic ?? null,
        meanings: entry.meanings,
        attribution: entry.attribution ?? null,
        source_url: entry.sourceUrl ?? null,
      });
    },
    {
      name: 'lookup_plugin_dictionary',
      description: translate("调用用户已安装的外部词典插件查询单词或术语释义、音标与例句。"),
      schema: z.object({
        term: z.string().describe(translate("要查询的单词或短语")),
        plugin_id: z.string().optional().describe(translate("可选，词典插件 ID 或名称")),
        source_language: z.string().optional().describe("Optional source language code, default auto."),
        target_language: z.string().optional().describe("Optional target language code, default zh-CN."),
      }),
    }
  );

  const exportNotesViaPlugin = tool(
    async ({ book_id, plugin_id }) => {
      if (isPrivateContext) {
        return JSON.stringify({ ok: false, error: translate("私密书籍上下文已禁用外部插件调用。") });
      }
      const book = resolveBook(ctx, book_id ?? ctx.activeBookId);
      if (!book || book.isPrivate) {
        return JSON.stringify({ ok: false, error: translate("未找到可导出的公开书籍。") });
      }
      const resolvedPlugin = resolveAgentSourcePlugin(enabledSourcePlugins, plugin_id, 'export-target');
      if (!resolvedPlugin.ok) {
        const msg = resolvedPlugin.reason === 'none'
          ? translate("当前未启用笔记导出插件。")
          : resolvedPlugin.reason === 'ambiguous'
          ? translate("已启用多个导出插件，请指定 plugin_id：{list}", { list: formatPluginList(resolvedPlugin.candidates) })
          : translate("未找到导出插件「{id}」，当前可用：{list}", { id: plugin_id ?? '', list: formatPluginList(resolvedPlugin.candidates) });
        return JSON.stringify({ ok: false, error: msg });
      }
      const plugin = resolvedPlugin.plugin;
      const result = await sourcePluginBridge.exportBookNotes({
        pluginId: plugin.id,
        book,
      });
      if (!result.ok) {
        return JSON.stringify({
          ok: false,
          error_code: result.errorCode ?? 'unavailable',
          error: result.message || translate("导出到「{name}」失败", { name: plugin.name }),
        });
      }
      const summary = result.message || translate("已将《{title}》的读书笔记导出到「{name}」", {
        title: book.title,
        name: plugin.name,
      });
      actionsTaken.push(summary);
      return JSON.stringify({
        _summary: summary,
        ok: true,
        plugin_id: plugin.id,
        plugin_name: plugin.name,
        book_title: book.title,
        ...(result.url ? { url: result.url } : {}),
      });
    },
    {
      name: 'export_notes_via_plugin',
      description: translate("通过用户已安装的外部笔记导出插件，将指定非私密书籍的划线、想法与书签导出到外部目标（如 Notion/Obsidian 等）。"),
      schema: z.object({
        book_id: z.string().optional().describe(translate("目标书籍 ID 或书名")),
        plugin_id: z.string().optional().describe(translate("可选，导出插件 ID 或名称")),
      }),
    }
  );

  const externalKnowledgeProvidersOnly = enabledKnowledgeProviders.filter((p) =>
    p.id.startsWith('external-knowledge:'),
  );
  const canSearchKnowledgeProviders =
    !isPrivateContext
    && (ctx.scopeBookId !== 'none'
      ? enabledKnowledgeProviders.length > 0
      : externalKnowledgeProvidersOnly.length > 0);
  const canImportCuratedArticle =
    !isPrivateContext && Boolean(ctx.onImportBook || ctx.onImportWebArticle);

  const searchKnowledgeProviders = tool(
    async ({ query, book_id, limit }) => {
      if (isPrivateContext) {
        return JSON.stringify({ ok: false, error: '私密书籍上下文已禁用外部知识源检索。' });
      }
      if (ctx.scopeBookId === 'none' && externalKnowledgeProvidersOnly.length === 0) {
        return JSON.stringify({ ok: false, error: '当前模式已关闭知识源检索。' });
      }
      const book = book_id && ctx.scopeBookId !== 'none' ? resolveBook(ctx, book_id) : undefined;
      if (book_id && ctx.scopeBookId !== 'none' && !book) {
        return JSON.stringify({ ok: false, error: translate("未找到书籍") });
      }
      const filterBookIds = ctx.scopeBookId === 'none'
        ? undefined
        : book
          ? [book.id]
          : visibleBooks.length > 0
            ? visibleBooks.map((b) => b.id)
            : undefined;
      const cap = Math.min(20, Math.max(1, limit ?? 8));
      const knowledgeQuery = {
        query: query.trim(),
        ...(filterBookIds ? { bookIds: filterBookIds } : {}),
        limit: cap,
        isPrivateContext,
        signal,
      };
      const [hostSnippets, ...externalSets] = await Promise.all([
        ctx.scopeBookId === 'none'
          ? Promise.resolve([])
          : queryKnowledgeProviders(knowledgeQuery, isPluginEnabled),
        ...externalKnowledgeProvidersOnly.map((provider) =>
          Promise.resolve(provider.search(knowledgeQuery)).catch(() => []),
        ),
      ]);
      const rawSnippets = [...hostSnippets, ...externalSets.flat()]
        .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
        .slice(0, cap);
      const safeSnippets = rawSnippets.filter(
        (snippet) => !snippet.bookId || !privateBookIds.has(snippet.bookId),
      );
      const contentBudgetPerItem = safeSnippets.length <= 4 ? 3800 : 1100;
      const recorded = safeSnippets.map((snippet) => {
        const record = evidenceStore.addKnowledgeSnippet({
          idKey: `${snippet.providerId}:${snippet.id}`,
          providerId: snippet.providerId,
          title: snippet.title,
          content: snippet.content,
          bookId: snippet.bookId,
        });
        const metaUrl =
          typeof snippet.metadata?.url === 'string' && snippet.metadata.url.trim()
            ? snippet.metadata.url.trim()
            : undefined;
        const sourceKind =
          typeof snippet.metadata?.sourceKind === 'string' && snippet.metadata.sourceKind.trim()
            ? snippet.metadata.sourceKind.trim()
            : undefined;
        return {
          evidence_id: record.id,
          provider_id: snippet.providerId,
          kind: snippet.kind,
          title: snippet.title,
          content: snippet.content.slice(0, contentBudgetPerItem),
          ...(metaUrl ? { url: metaUrl } : {}),
          ...(sourceKind ? { source_kind: sourceKind } : {}),
          ...(snippet.bookId ? { book_id: snippet.bookId } : {}),
          ...(snippet.bookTitle ? { book_title: snippet.bookTitle } : {}),
          ...(typeof snippet.chapterIndex === 'number' ? { chapter_index: snippet.chapterIndex } : {}),
          ...(snippet.chapterTitle ? { chapter_title: snippet.chapterTitle } : {}),
          ...(typeof snippet.score === 'number' ? { score: snippet.score } : {}),
        };
      });
      return JSON.stringify({
        _summary: recorded.length > 0
          ? `在已注册知识源中找到 ${recorded.length} 条相关资料`
          : '在已注册知识源中未找到相关资料',
        ok: true,
        query,
        count: recorded.length,
        snippets: recorded,
      });
    },
    {
      name: 'search_knowledge_providers',
      description:
        "Search registered knowledge providers (notes, glossaries, vocabulary, study cards, or external plugins such as X Source) for relevant snippets, threads, or long-form articles.",
      schema: z.object({
        query: z.string().describe('检索问题、概念、@博主、链接或核心关键词'),
        book_id: z.string().optional().describe(translate("目标书籍 ID 或书名")),
        limit: z.number().int().min(1).max(20).optional().describe("Maximum snippets to return, default 8"),
      }),
    }
  );

  const importArticleToLibrary = tool(
    async ({ title, content_kind, url, markdown, author, source_url }) => {
      if (isPrivateContext) {
        return JSON.stringify({ ok: false, error: '私密书籍上下文已禁用文章导入。' });
      }
      if (!ctx.onImportBook && !ctx.onImportWebArticle) {
        return JSON.stringify({ ok: false, error: translate("当前页面暂不支持自动导入书架。") });
      }

      const cleanTitle = title.trim();
      const cleanAuthor = author?.trim() || undefined;
      const rawUrl = url?.trim() || '';
      const rawSourceUrl = source_url?.trim() || rawUrl || '';
      const rawMarkdown = markdown?.trim() || '';

      if (!rawUrl && !rawMarkdown) {
        return JSON.stringify({
          ok: false,
          error_code: 'missing_content',
          error: '请至少提供公开文章链接（url）或完整的长文正文（markdown）。',
        });
      }

      let validatedUrl: string | undefined;
      if (rawUrl) {
        try {
          validatedUrl = validateAgentPublicUrl(rawUrl);
        } catch (err) {
          return JSON.stringify({
            ok: false,
            error_code: 'invalid_url',
            error: err instanceof Error ? err.message : '链接不是合法的公网 http(s) 地址。',
          });
        }
      }

      let validatedSourceUrl: string | undefined;
      if (rawSourceUrl) {
        try {
          validatedSourceUrl = validateAgentPublicUrl(rawSourceUrl);
        } catch {
          validatedSourceUrl = validatedUrl;
        }
      }

      // Duplicate protection against visible library books (by sourceUrl or exact title+author).
      const lowerTitle = cleanTitle.toLowerCase();
      const lowerAuthor = (cleanAuthor ?? '').toLowerCase();
      const normalizedTargetUrl = validatedUrl?.replace(/\/+$/, '').toLowerCase();
      const duplicateBook = ctx.books.find((b) => {
        if (b.isPrivate) return false;
        if (
          normalizedTargetUrl
          && typeof b.sourceUrl === 'string'
          && b.sourceUrl.trim().replace(/\/+$/, '').toLowerCase() === normalizedTargetUrl
        ) {
          return true;
        }
        const bt = b.title.trim().toLowerCase();
        const ba = (b.author ?? '').trim().toLowerCase();
        return bt === lowerTitle && (!lowerAuthor || !ba || ba === lowerAuthor);
      });
      if (duplicateBook) {
        return JSON.stringify({
          ok: false,
          error_code: 'already_in_library',
          error: `书架中已存在《${duplicateBook.title}》，无需重复导入。`,
        });
      }

      // Hard anti-short-tweet check whenever Markdown body is provided.
      if (rawMarkdown) {
        const check = evaluateLongFormBodyText(rawMarkdown);
        if (!check.isSubstantial) {
          return JSON.stringify({
            ok: false,
            error_code: 'content_too_short',
            error: `正文有效长度仅约 ${check.effectiveChars} 字符（疑似短推或简短摘要），按规则不予入库。仅支持长文章、深度长推 Thread 或完整外链长文。`,
          });
        }
      }

      // Prevent importing plain X/Twitter status URLs blindly without extracted long-form content.
      const isPlainXStatusUrl = Boolean(validatedUrl && X_PLAIN_STATUS_URL_RE.test(validatedUrl));
      if (!rawMarkdown && isPlainXStatusUrl && content_kind !== 'x-article') {
        return JSON.stringify({
          ok: false,
          error_code: 'short_tweet_guard',
          error: '普通 X/Twitter 推文链接不能直接入库（可能为短推或触发登录墙）。请先用 search_knowledge_providers 完整解析该链接，确认属于 X 长文章或深度 Thread 后再带完整 markdown 或展开后的外链文章 url 入库。',
        });
      }

      const importAsMarkdownFile = async (bodyMarkdown: string, effectiveTitle: string, effectiveAuthor?: string) => {
        if (!ctx.onImportBook) {
          throw new Error('当前环境不支持导入 Markdown 文件到书架。');
        }
        const doc = buildCuratedArticleMarkdown({
          title: effectiveTitle,
          author: effectiveAuthor,
          sourceUrl: validatedSourceUrl,
          contentKind: content_kind,
          markdown: bodyMarkdown,
        });
        const fileName = `${sanitizeArticleFileStem(effectiveTitle)}.md`;
        const file = new File([doc], fileName, { type: 'text/markdown;charset=utf-8' });
        await ctx.onImportBook(file, {
          title: effectiveTitle,
          author: effectiveAuthor,
        });
        return { title: effectiveTitle, author: effectiveAuthor, fileName, mode: 'markdown' as const };
      };

      try {
        // 1. Prefer live web article extraction for non-X web articles / papers (or X Articles without supplied Markdown).
        const preferLiveWebImport =
          Boolean(validatedUrl && ctx.onImportWebArticle)
          && (
            !rawMarkdown
            || ((content_kind === 'web-article' || content_kind === 'research-paper') && !isPlainXStatusUrl)
          );

        if (preferLiveWebImport && validatedUrl && ctx.onImportWebArticle) {
          try {
            const imported = await ctx.onImportWebArticle(
              validatedUrl,
              { title: cleanTitle, author: cleanAuthor },
              signal,
            );
            const finalTitle = imported?.title?.trim() || cleanTitle;
            const summary = `已将长文章《${finalTitle}》导入书架`;
            actionsTaken.push(summary);
            return JSON.stringify({
              _summary: summary,
              ok: true,
              mode: 'web-article',
              content_kind,
              title: finalTitle,
              author: imported?.author ?? cleanAuthor ?? null,
              url: validatedUrl,
              ...(typeof imported?.charCount === 'number' ? { char_count: imported.charCount } : {}),
            });
          } catch (webErr) {
            if (!rawMarkdown) {
              throw webErr;
            }
            // Fall through to supplied Markdown when live webpage fetch hits paywall/login wall.
          }
        }

        // 2. Import supplied substantial Markdown (X Article / unrolled Thread / long post).
        if (rawMarkdown) {
          const imported = await importAsMarkdownFile(rawMarkdown, cleanTitle, cleanAuthor);
          const summary = `已将《${imported.title}》导入书架`;
          actionsTaken.push(summary);
          return JSON.stringify({
            _summary: summary,
            ok: true,
            mode: 'markdown',
            content_kind,
            title: imported.title,
            author: imported.author ?? null,
            file_name: imported.fileName,
            ...(validatedSourceUrl ? { source_url: validatedSourceUrl } : {}),
          });
        }

        // 3. Fallback when only `url` + `onImportBook` exist (e.g. headless/web fallback): fetch via web_fetch and validate length.
        if (validatedUrl && webAccessAllowed && ctx.onImportBook) {
          const page = await fetchWebPageForAgent(
            { url: validatedUrl, startChar: 0, maxChars: 12_000, signal },
            ctx.webTransport,
          );
          const check = evaluateLongFormBodyText(page.content);
          if (!check.isSubstantial) {
            return JSON.stringify({
              ok: false,
              error_code: 'content_too_short',
              error: '抓取到的页面正文篇幅过短（不符合长文章标准），已取消入库。',
            });
          }
          const imported = await importAsMarkdownFile(
            page.content,
            cleanTitle || page.title,
            cleanAuthor || page.author,
          );
          const summary = `已将长文章《${imported.title}》导入书架`;
          actionsTaken.push(summary);
          return JSON.stringify({
            _summary: summary,
            ok: true,
            mode: 'web-markdown-fallback',
            content_kind,
            title: imported.title,
            author: imported.author ?? null,
            file_name: imported.fileName,
            url: validatedUrl,
          });
        }

        return JSON.stringify({
          ok: false,
          error_code: 'unavailable',
          error: '当前环境无法直接抓取该链接，请提供完整长文 markdown 后重试。',
        });
      } catch (err) {
        if (signal ? signal.aborted : (err instanceof Error && err.name === 'AbortError')) {
          throw err;
        }
        return JSON.stringify({
          ok: false,
          error_code: 'import_failed',
          error: err instanceof Error ? err.message : '文章导入失败，请稍后重试。',
        });
      }
    },
    {
      name: 'import_article_to_library',
      description:
        'Import a curated long-form article, X Article, unrolled long Thread, or linked web essay/paper into the user bookshelf (requires user approval). NEVER call this for short tweets, brief quotes, or casual posts; short tweets must only be summarized in chat.',
      schema: z.object({
        title: z.string().min(1).max(200).describe('清晰的文章或长推专题标题'),
        content_kind: z
          .enum(['x-article', 'long-thread', 'web-article', 'research-paper', 'long-post'])
          .describe('内容类型：仅限长文章、深度长推 Thread、外链文章或论文；严禁用于短推'),
        url: z.string().optional().describe('公开 https:// 长文章链接（外链博客/Substack/论文/X Article 等）'),
        markdown: z.string().optional().describe('已完整提取的长文章或连载 Thread Markdown 正文（必须为实质长文，短推会被拒绝）'),
        author: z.string().max(120).optional().describe('作者名或 @handle'),
        source_url: z.string().optional().describe('可选，原始推文或出处链接'),
      }),
    }
  );

  const renderPluginCard = tool(
    async ({ plugin_id, query, text, book_title, chapter_title }) => {
      if (isPrivateContext) {
        return JSON.stringify({ ok: false, error: translate("私密书籍上下文已禁用外部插件调用。") });
      }
      if (typeof sourcePluginBridge.renderDeclarativeCard !== 'function') {
        return JSON.stringify({ ok: false, error: '当前环境不支持调用插件交互卡片。' });
      }
      const resolvedPlugin = resolveAgentSourcePlugin(declarativeUiPlugins, plugin_id, 'declarative-ui');
      if (!resolvedPlugin.ok) {
        const msg = resolvedPlugin.reason === 'none'
          ? '当前未启用支持交互卡片的外部插件。'
          : resolvedPlugin.reason === 'ambiguous'
          ? `已启用多个交互卡片插件，请指定 plugin_id：${formatPluginList(resolvedPlugin.candidates)}`
          : `未找到交互卡片插件「${plugin_id ?? ''}」，当前可用：${formatPluginList(resolvedPlugin.candidates)}`;
        return JSON.stringify({ ok: false, error: msg });
      }
      const target = resolvedPlugin.plugin;
      const request: DeclarativeCardRequest = {
        surface: 'agent-tool',
        ...(query?.trim() ? { query: query.trim() } : {}),
        ...(text?.trim() ? { text: text.trim() } : {}),
        ...(book_title?.trim() ? { bookTitle: book_title.trim() } : {}),
        ...(chapter_title?.trim() ? { chapterTitle: chapter_title.trim() } : {}),
      };

      let result;
      try {
        result = await sourcePluginBridge.renderDeclarativeCard(target.id, request);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (reason === 'invalid_response') {
          return JSON.stringify({
            ok: false,
            error: '插件返回的交互卡片格式无效，已拦截。',
          });
        }
        return JSON.stringify({
          ok: false,
          error: `插件「${target.name}」生成交互卡片失败：${reason || 'unavailable'}`,
        });
      }

      const parsed = parsePlipUiSpec(result?.spec);
      if (!parsed.ok) {
        return JSON.stringify({
          ok: false,
          error: '插件返回的交互卡片格式无效，已拦截。',
        });
      }

      const cleanTitle =
        typeof result?.title === 'string'
          ? result.title
              // eslint-disable-next-line no-control-regex
              .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, '')
              .replace(/[\r\n\t]+/g, ' ')
              .trim()
              .slice(0, 240) || undefined
          : undefined;
      const plipUiBlock = '```plip-ui\n' + JSON.stringify(parsed.spec) + '\n```';

      return JSON.stringify({
        _summary: '已通过插件生成交互卡片',
        ok: true,
        plugin_id: target.id,
        plugin_name: target.name,
        ...(cleanTitle !== undefined ? { title: cleanTitle } : {}),
        plip_ui_block: plipUiBlock,
        spec: parsed.spec,
      });
    },
    {
      name: 'render_plugin_card',
      description:
        'Invoke an installed sandboxed declarative-ui plugin to generate a validated interactive reading card and return a ready-to-embed ```plip-ui block.',
      schema: z.object({
        plugin_id: z.string().optional().describe('Optional declarative-ui plugin ID or name; omit when only one plugin is enabled.'),
        query: z.string().optional().describe('Query or topic for the interactive card.'),
        text: z.string().optional().describe('Selected passage or source text for the card.'),
        book_title: z.string().optional().describe('Optional related book title.'),
        chapter_title: z.string().optional().describe('Optional related chapter title.'),
      }),
    }
  );

  const artifactStore = harnessOptions.artifactStore;
  const readToolArtifact = artifactStore
    ? tool(
        async ({ artifact_id, offset, limit, query }) => {
          const result = artifactStore.read(artifact_id, { offset, limit, query });
          if (!result.ok) {
            return JSON.stringify({
              _summary: `未找到工具输出工件：${artifact_id}`,
              ok: false,
              artifact_id,
              content: '',
              offset: offset ?? 0,
              next_offset: null,
              total_chars: 0,
              matched_lines: undefined,
              error: result.error,
            });
          }
          const summary =
            typeof result.matchedLines === 'number'
              ? `已在工件 ${result.artifactId} 中匹配 ${result.matchedLines} 行`
              : `已读取工件 ${result.artifactId}（${result.content.length}/${result.totalChars} 字）`;
          return JSON.stringify({
            _summary: summary,
            ok: true,
            artifact_id: result.artifactId,
            content: result.content,
            offset: result.offset,
            next_offset: result.nextOffset,
            total_chars: result.totalChars,
            ...(typeof result.matchedLines === 'number'
              ? { matched_lines: result.matchedLines }
              : {}),
          });
        },
        {
          name: 'read_tool_artifact',
          description:
            'Read a paginated character slice or keyword-filtered lines from an oversized tool output artifact referenced by `_artifact_id`.',
          schema: z.object({
            artifact_id: z.string().describe('Artifact ID from `_artifact_id`, e.g. "art_1"'),
            offset: z.number().int().min(0).optional().describe('Character offset to start reading from (default 0)'),
            limit: z.number().int().min(200).max(8000).optional().describe('Maximum characters to return (200-8000, default 4000)'),
            query: z.string().optional().describe('Optional keyword filter to return matching lines with line numbers'),
          }),
        },
      )
    : undefined;

  let askUserCallSeq = 0;
  const askUserHandler = harnessOptions.askUserHandler;
  const askUserTool = askUserHandler
    ? tool(
        async (args) => {
          askUserCallSeq += 1;
          const request = createAskUserRequest({
            runId: harnessOptions.runId ?? 'run_default',
            toolCallId: `ask_${Date.now().toString(36)}_${askUserCallSeq}`,
            question: args.question,
            context: args.context,
            options: args.options,
            multiSelect: args.multiSelect,
            allowCustomInput: args.allowCustomInput,
          });
          if (request.options.length < 2) {
            return JSON.stringify({
              ok: false,
              answered: false,
              error: 'ask_user requires at least 2 distinct options.',
            });
          }
          const response = await askUserHandler(request, signal);
          signal?.throwIfAborted();
          const validation = validateAskUserResponse(request, response);
          if (!validation.ok) {
            return JSON.stringify({
              ok: false,
              answered: false,
              reason: validation.reason,
              error: validation.message,
            });
          }
          return formatAskUserToolResult(request, response);
        },
        {
          name: 'ask_user',
          description:
            'Ask the user a structured disambiguation question with 2 to 6 selectable options (and optional free-text input) when a request has genuine ambiguity such as multiple editions/formats or unclear scope.',
          schema: askUserInputSchema,
        },
      )
    : undefined;

  const cloudConnected = isCloudDriveConnected();
  const coreTools: ToolSet = {
    list_library_books: listLibraryBooks,
    rag_search_library: ragSearchLibrary,
    ...(readToolArtifact ? { read_tool_artifact: readToolArtifact } : {}),
    ...(askUserTool ? { ask_user: askUserTool } : {}),
    ...(canSearchKnowledgeProviders
      ? { search_knowledge_providers: searchKnowledgeProviders }
      : {}),
    ...(canImportCuratedArticle
      ? { import_article_to_library: importArticleToLibrary }
      : {}),
    ...(!isPrivateContext
      && declarativeUiPlugins.length > 0
      && typeof sourcePluginBridge.renderDeclarativeCard === 'function'
      ? { render_plugin_card: renderPluginCard }
      : {}),
    read_chapter_excerpt: readChapterExcerpt,
    get_book_overview: getBookOverview,
    trace_term_in_book: traceTermInBook,
    web_search: webSearch,
    web_fetch: webFetch,
    search_book_source: searchBookSource,
    download_book_from_source: downloadBookFromSource,
    lookup_plugin_dictionary: lookupPluginDictionary,
    export_notes_via_plugin: exportNotesViaPlugin,
    get_reading_analytics: getReadingAnalytics,
    open_book_passage: openBookPassage,
    control_audiobook: controlAudiobook,
    control_translation: controlTranslation,
    ...(cloudConnected
      ? {
          [AGENT_APP_TOOLS.listDesktopJobs]: listDesktopJobs,
          [AGENT_APP_TOOLS.enqueueDesktopWork]: enqueueDesktopWork,
          [AGENT_APP_TOOLS.clearCloudAudiobookPack]: clearCloudAudiobookPack,
        }
      : {}),
    [AGENT_APP_TOOLS.webdavSyncStatus]: webdavSyncStatus,
    update_reading_appearance: updateReadingAppearance,
  };

  const pluginToolHost: AgentPluginToolHost<ToolSet[string]> & {
    readonly currentConversationId?: string;
    readonly isPrivateContext: boolean;
    readonly privateBookIds: ReadonlySet<string>;
  } = {
    visibleBooks,
    visibleNotes,
    resolveBook: (bookIdOrQuery) => resolveBook(ctx, bookIdOrQuery),
    getBookChapter,
    saveAnnotation,
    onAnnotationsMutated: ctx.onAnnotationsMutated,
    recordAction: (summary) => { actionsTaken.push(summary); },
    createTool: tool,
    ...(ctx.currentConversationId ? { currentConversationId: ctx.currentConversationId } : {}),
    isPrivateContext,
    privateBookIds,
  };

  const composed = composeAgentTools(
    coreTools,
    pluginToolContributions,
    pluginToolHost,
    {
      isPrivateContext,
      baseLabels: TOOL_LABELS,
    },
  );

  for (const [toolName, meta] of Object.entries(composed.meta)) {
    const existingPolicy = policyByToolName.get(toolName);
    if (!existingPolicy) continue;
    if (meta.riskLevel !== undefined || meta.requiresApproval !== undefined) {
      const metaOverride: Partial<ToolPolicyEntry> = {
        ...(meta.riskLevel !== undefined ? { riskLevel: meta.riskLevel } : {}),
        ...(meta.requiresApproval !== undefined && (meta.requiresApproval === true || meta.riskLevel !== 'high-risk')
          ? { requiresApproval: meta.requiresApproval }
          : {}),
        ...(composed.labels[toolName] ? { description: composed.labels[toolName] } : {}),
      };
      const callerOverride = harnessOptions.toolPolicyOverrides?.[toolName];
      const reconciled = resolveToolPolicy(toolName, {
        [toolName]: {
          ...metaOverride,
          ...(callerOverride ?? {}),
        },
      });
      Object.assign(existingPolicy, reconciled);
    }
  }

  return composed;
}

