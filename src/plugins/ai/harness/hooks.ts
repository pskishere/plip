import { stableSerialize } from './toolPolicy.ts';
import type {
  HarnessRuntimeState,
  ToolSelectionContext,
  VerificationResult,
} from './types.ts';

/** Tools that cannot produce useful output when the visible library is empty or excluded. */
const BOOK_REQUIRED_TOOLS = new Set([
  'rag_search_library',
  'read_chapter_excerpt',
  'get_book_overview',
  'trace_term_in_book',
  'open_book_passage',
  'create_reading_note',
  'control_translation',
  'enqueue_desktop_work',
  'clear_cloud_audiobook_pack',
]);

/** Library lookup tools pruned when a non-book prompt clearly targets the open web. */
const LIBRARY_LOOKUP_TOOLS = new Set([
  'list_library_books',
  'rag_search_library',
  'read_chapter_excerpt',
  'get_book_overview',
  'trace_term_in_book',
]);

/** Network tools gated by explicit web-access opt-in and forbidden in private-book contexts. */
export const WEB_ACCESS_TOOLS = new Set([
  'web_search',
  'web_fetch',
]);

/** External `.plipx` source plugin tools gated by installed capabilities and forbidden in private-book contexts. */
export const EXTERNAL_SOURCE_PLUGIN_TOOLS = new Set([
  'search_book_source',
  'download_book_from_source',
  'lookup_plugin_dictionary',
  'export_notes_via_plugin',
]);

const EXPLICIT_WEB_INTENT_RE =
  /https?:\/\/\S+|联网|上网|网上(?:搜|查|找|看)|网搜|网页|新闻|热搜|最新消息|最新动态|最新进展|实时|天气|股价|汇率|官网|\b(?:web\s*search|search\s+(?:the\s+)?web|search\s+online|look\s+up\s+online|latest\s+news|current\s+weather|from\s+the\s+web)\b|ウェブ検索|ネット検索|最新ニュース/i;

const LIBRARY_REFERENCE_RE =
  /书架|书库|我的书|本地书|这本书|那本书|本书|原著|原文|章节|这一章|第[\d一二三四五六七八九十百千两]+章|读书笔记|我的笔记|批注|划线|摘录|听书|朗读|翻页|\b(?:my\s+books?|my\s+library|bookshelf|this\s+book|chapter|excerpt|reading\s+notes?|annotations?|audiobook)\b|本棚|蔵書|この本|読書ノート/i;

/**
 * Conservatively detects prompts that clearly target external web content or URLs
 * without referencing the user's library or any visible book title.
 */
export function isExplicitWebOnlyPrompt(
  prompt: string | undefined,
  visibleBookTitles?: readonly string[]
): boolean {
  const cleaned = prompt?.trim();
  if (!cleaned) return false;
  if (!EXPLICIT_WEB_INTENT_RE.test(cleaned)) return false;
  if (LIBRARY_REFERENCE_RE.test(cleaned)) return false;
  const lower = cleaned.toLowerCase();
  if (visibleBookTitles) {
    for (const rawTitle of visibleBookTitles) {
      const title = rawTitle.trim().toLowerCase();
      if (title.length >= 2 && lower.includes(title)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Conservatively detects prompts that explicitly name an installed external source
 * plugin (e.g. "帮我在 zlib 搜一下...") without referencing the local library.
 */
export function isExplicitSourcePluginOnlyPrompt(
  prompt: string | undefined,
  sourcePluginNames?: readonly string[],
  visibleBookTitles?: readonly string[]
): boolean {
  const cleaned = prompt?.trim();
  if (!cleaned || !sourcePluginNames || sourcePluginNames.length === 0) return false;
  if (LIBRARY_REFERENCE_RE.test(cleaned)) return false;
  const lower = cleaned.toLowerCase();
  const mentionsPlugin = sourcePluginNames.some((rawName) => {
    const token = rawName.trim().toLowerCase();
    return token.length >= 2 && lower.includes(token);
  });
  if (!mentionsPlugin) return false;
  if (visibleBookTitles) {
    for (const rawTitle of visibleBookTitles) {
      const title = rawTitle.trim().toLowerCase();
      if (title.length >= 2 && lower.includes(title)) {
        return false;
      }
    }
  }
  return true;
}

/**
 * `beforeToolSelection` hook (Gemini CLI pattern):
 * Dynamically trims tools that are provably unusable or disallowed in the current
 * app/privacy/intent state, saving tool-schema tokens and enforcing host policy.
 */
export function selectToolsForTurn<T>(
  allTools: Record<string, T>,
  ctx: ToolSelectionContext
): { selected: Record<string, T>; hidden: string[] } {
  const selected: Record<string, T> = {};
  const hidden: string[] = [];
  const allowWeb = Boolean(ctx.webAccessEnabled) && !ctx.isPrivateContext;
  const allowExternalPlugins = !ctx.isPrivateContext;
  const excludeLibrary = ctx.libraryScope === 'none';
  const webOnlyTurn =
    allowWeb
    && ctx.libraryScope !== 'book'
    && !excludeLibrary
    && isExplicitWebOnlyPrompt(ctx.userPrompt, ctx.visibleBookTitles);
  const pluginOnlyTurn =
    allowExternalPlugins
    && ctx.libraryScope !== 'book'
    && !excludeLibrary
    && isExplicitSourcePluginOnlyPrompt(ctx.userPrompt, ctx.sourcePluginNames, ctx.visibleBookTitles);

  for (const [name, tool] of Object.entries(allTools)) {
    if (WEB_ACCESS_TOOLS.has(name) && !allowWeb) {
      hidden.push(name);
      continue;
    }
    if (EXTERNAL_SOURCE_PLUGIN_TOOLS.has(name)) {
      if (!allowExternalPlugins) {
        hidden.push(name);
        continue;
      }
      if (name === 'search_book_source' && !ctx.hasBookSourcePlugins) {
        hidden.push(name);
        continue;
      }
      if (name === 'download_book_from_source' && !ctx.hasBookDownloadPlugins) {
        hidden.push(name);
        continue;
      }
      if (name === 'lookup_plugin_dictionary' && !ctx.hasDictionaryPlugins) {
        hidden.push(name);
        continue;
      }
      if (
        name === 'export_notes_via_plugin'
        && (!ctx.hasExportTargetPlugins || excludeLibrary || ctx.visibleBookCount === 0)
      ) {
        hidden.push(name);
        continue;
      }
    }
    if (name === 'import_article_to_library' && !allowExternalPlugins) {
      hidden.push(name);
      continue;
    }
    if (excludeLibrary && (BOOK_REQUIRED_TOOLS.has(name) || name === 'list_library_books' || name === 'search_my_notes')) {
      hidden.push(name);
      continue;
    }
    if ((webOnlyTurn || pluginOnlyTurn) && LIBRARY_LOOKUP_TOOLS.has(name)) {
      hidden.push(name);
      continue;
    }
    if (ctx.visibleBookCount === 0 && BOOK_REQUIRED_TOOLS.has(name)) {
      hidden.push(name);
      continue;
    }
    if (ctx.annotationCount === 0 && name === 'search_my_notes') {
      hidden.push(name);
      continue;
    }
    if (ctx.visibleBookCount === 0 && !ctx.hasDailyStats && name === 'get_reading_analytics') {
      hidden.push(name);
      continue;
    }
    selected[name] = tool;
  }

  return { selected, hidden };
}

export function toolCallFingerprint(toolName: string, args: Record<string, unknown>): string {
  return `${toolName}:${stableSerialize(args)}`;
}

/**
 * Detects structured business-level failures returned as JSON strings by tool executors
 * (e.g. `{ ok: false, error: "..." }`) so failed calls are neither cached as successful
 * nor allowed to bypass the consecutive-error circuit breaker.
 */
export function isStructuredToolFailure(rawOutput: string): boolean {
  const trimmed = rawOutput.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
    // Host approval denial is a deliberate user/policy gate, not a tool runtime crash.
    if (parsed.approval_denied === true) return false;
    if (parsed.ok === false || parsed.opened === false || parsed.saved === false) return true;
    if (typeof parsed.error === 'string' && parsed.error.trim().length > 0 && parsed.ok !== true) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * `beforeTool` hook (Gemini CLI / ADK policy plane):
 * Prevents runaway loops caused by repeating identical successful tool calls,
 * exceeding per-run web request budgets, or hammering failing tools past the
 * consecutive-error circuit breaker.
 */
export function guardToolCall(
  toolName: string,
  args: Record<string, unknown>,
  state: HarnessRuntimeState
):
  | { allowed: true; fingerprint: string }
  | {
      allowed: false;
      reason: 'duplicate' | 'error_limit' | 'web_budget_limit' | 'plugin_budget_limit';
      message: string;
    } {
  if (state.consecutiveToolErrors >= state.maxConsecutiveToolErrors) {
    state.blockedCalls += 1;
    return {
      allowed: false,
      reason: 'error_limit',
      message: '工具连续失败已达熔断上限。请停止继续调用工具，直接基于已有信息向用户清晰作答。',
    };
  }

  if (toolName === 'web_search' && state.webSearchCount >= state.maxWebSearches) {
    state.blockedCalls += 1;
    return {
      allowed: false,
      reason: 'web_budget_limit',
      message: `本轮联网搜索已达上限（${state.maxWebSearches} 次）。请直接整合已收集到的联网结果作答，或对已找到的关键网页调用 web_fetch 精读。`,
    };
  }

  if (toolName === 'web_fetch' && state.webFetchCount >= state.maxWebFetches) {
    state.blockedCalls += 1;
    return {
      allowed: false,
      reason: 'web_budget_limit',
      message: `本轮网页读取已达上限（${state.maxWebFetches} 次）。请停止继续抓取网页，直接基于已获取的资料清晰作答。`,
    };
  }

  if (toolName === 'download_book_from_source' && state.pluginDownloadCount >= state.maxPluginDownloads) {
    state.blockedCalls += 1;
    return {
      allowed: false,
      reason: 'plugin_budget_limit',
      message: `本轮自动下载入库已达上限（${state.maxPluginDownloads} 本），以避免过度消耗插件下载额度。请先向用户汇报已完成导入的结果，如需继续下载可由用户确认后再执行。`,
    };
  }

  const fingerprint = toolCallFingerprint(toolName, args);
  const priorRound = state.succeededToolFingerprints.get(fingerprint);
  if (priorRound !== undefined) {
    state.blockedCalls += 1;
    return {
      allowed: false,
      reason: 'duplicate',
      message: `已拦截重复调用：本轮对话第 ${priorRound + 1} 轮已用相同参数成功执行过 ${toolName}。请直接复用已有结果，或换用不同参数/工具；若证据已充分请立即输出最终回答。`,
    };
  }

  return { allowed: true, fingerprint };
}

const PROTECTED_CODE_SPAN_RE = /(```[\s\S]*?(?:```|$)|``[^\n]+?``|`[^`\n]+`)/g;

/**
 * Deterministically strips out-of-range book `[N]` (> `citationCount`) and web
 * `[WN]` (> `webSourceCount`) citation markers from prose while preserving fenced
 * code blocks, inline code spans, and Markdown links like `[1](url)`.
 */
export function stripInvalidCitationMarkers(
  answer: string,
  citationCount: number,
  webSourceCount = 0
): { text: string; removedCount: number } {
  if (!answer) return { text: answer, removedCount: 0 };

  let removedCount = 0;
  const parts = answer.split(PROTECTED_CODE_SPAN_RE);

  const cleanedParts = parts.map((segment, index) => {
    // Odd indices are captured fenced/inline code spans — keep them untouched.
    if (index % 2 === 1 || !segment) return segment;

    let sentinel = '\uE000';
    while (segment.includes(sentinel)) {
      sentinel += '\uE001';
    }

    let segmentRemoved = 0;
    const marked = segment.replace(
      /\[(W)?(\d{1,3})\](?!\()/g,
      (full, isWeb: string | undefined, numStr: string) => {
        const idx = Number(numStr);
        const maxAllowed = isWeb ? webSourceCount : citationCount;
        if (idx >= 1 && idx <= 200 && idx > maxAllowed) {
          segmentRemoved += 1;
          removedCount += 1;
          return sentinel;
        }
        return full;
      }
    );

    if (segmentRemoved === 0) return segment;

    const esc = sentinel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return marked
      // Collapse consecutive removed markers (e.g. "[9] [10]" or "[9][10]").
      .replace(new RegExp(`${esc}(?:[ \\t]*${esc})+`, 'g'), sentinel)
      // Drop horizontal spaces directly before a removed marker when followed by space, punctuation, newline, or EOL.
      .replace(
        new RegExp(`(?<=\\S)[ \\t]+${esc}(?=[ \\t\\r\\n，。；：、！？,.!?;:）)】」』》]|$)`, 'g'),
        ''
      )
      // Drop horizontal spaces directly after a removed marker at line start (e.g. "[9] text" -> "text").
      .replace(new RegExp(`(?<=^|\\n)${esc}[ \\t]+`, 'g'), '')
      // Remove any remaining sentinel placeholder.
      .replace(new RegExp(esc, 'g'), '');
  });

  return { text: cleanedParts.join(''), removedCount };
}

/**
 * `afterAgent` verifier hook (Google "Tightening the Harness" pattern):
 * Deterministically validates that every `[N]` book citation marker and `[WN]`
 * web citation marker in the draft answer points to a real source collected
 * during this run.
 */
export function verifyAgentResponse(
  answer: string,
  citationCount: number,
  state: HarnessRuntimeState,
  webSourceCount = 0,
  options?: { ignoreRetryBudget?: boolean }
): VerificationResult {
  if (!options?.ignoreRetryBudget && state.verificationRetries >= state.maxVerificationRetries) {
    return { ok: true };
  }

  // Strip fenced code blocks and inline code before scanning for citation markers
  // so array indices like `items[0]` or diagram labels never trigger false positives.
  const proseOnly = answer
    .replace(/```[\s\S]*?(?:```|$)/g, '')
    .replace(/`[^`\n]+`/g, '');

  const invalidBookMarkers: number[] = [];
  const seenBook = new Set<number>();
  for (const match of proseOnly.matchAll(/\[(\d{1,3})\](?!\()/g)) {
    const idx = Number(match[1]);
    if (idx >= 1 && idx <= 200 && idx > citationCount) {
      if (!seenBook.has(idx)) {
        seenBook.add(idx);
        invalidBookMarkers.push(idx);
      }
    }
  }

  const invalidWebMarkers: number[] = [];
  const seenWeb = new Set<number>();
  for (const match of proseOnly.matchAll(/\[W(\d{1,3})\](?!\()/g)) {
    const idx = Number(match[1]);
    if (idx >= 1 && idx <= 200 && idx > webSourceCount) {
      if (!seenWeb.has(idx)) {
        seenWeb.add(idx);
        invalidWebMarkers.push(idx);
      }
    }
  }

  if (invalidBookMarkers.length === 0 && invalidWebMarkers.length === 0) {
    return { ok: true };
  }

  const reasons: string[] = [];
  const hints: string[] = [];
  if (invalidBookMarkers.length > 0) {
    const list = invalidBookMarkers.map((n) => `[${n}]`).join('、');
    reasons.push(`invalid_book_citations:${list}`);
    hints.push(
      citationCount > 0
        ? `无效的书库引用编号 ${list}（本轮仅检索到 [1]–[${citationCount}] 号书库原文依据）`
        : webSourceCount > 0
        ? `无效的书库引用编号 ${list}（本轮无书库原文依据，联网来源请使用 [W1]–[W${webSourceCount}] 引用）`
        : `无效的书库引用编号 ${list}（本轮未检索到可引用的书库原文片段）`,
    );
  }
  if (invalidWebMarkers.length > 0) {
    const list = invalidWebMarkers.map((n) => `[W${n}]`).join('、');
    reasons.push(`invalid_web_citations:${list}`);
    hints.push(
      webSourceCount > 0
        ? `无效的联网引用编号 ${list}（本轮仅收集到 [W1]–[W${webSourceCount}] 号联网来源）`
        : `无效的联网引用编号 ${list}（本轮未收集到可引用的联网来源）`,
    );
  }

  return {
    ok: false,
    reason: reasons.join(';'),
    correctionPrompt: `【Harness 核验修正】你刚才的草稿包含${hints.join('；')}。请移除或修正这些无效编号，只使用真实存在的引用编号重新输出完整最终回答，不要提及本条核验提示。`,
  };
}
