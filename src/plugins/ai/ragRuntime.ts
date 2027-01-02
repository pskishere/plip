import { streamText } from 'ai';
import { uid } from '../../core/plugins/hostSdkCore';
import { createChatLanguageModel } from '../../core/plugins/hostAiSdk';
import { localizeLabel, translate } from './i18n';
import type { AgentToolStep, AiSettings, RagSearchResult } from '../../types/book';
import { ragModelPassage } from './ragEvidence';

function formatUrlHostPath(rawUrl: string, maxChars = 48): string {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.replace(/^www\./i, '');
    const path = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
    const combined = `${host}${path}`;
    return combined.length > maxChars ? `${combined.slice(0, maxChars)}…` : combined;
  } catch {
    const trimmed = rawUrl.trim();
    return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
  }
}

function formatToolArgsSummary(toolName: string, args: unknown): string {
  if (!args || typeof args !== 'object') return '';
  const record = args as Record<string, unknown>;
  if ((toolName === 'web_search' || toolName === 'rag_search_library' || toolName === 'search_knowledge_providers') && typeof record.query === 'string' && record.query.trim()) {
    const q = record.query.trim().replace(/\s+/g, ' ');
    return `「${q.length > 40 ? `${q.slice(0, 40)}…` : q}」`;
  }
  if (toolName === 'import_article_to_library') {
    const title = typeof record.title === 'string' && record.title.trim() ? record.title.trim() : '';
    const kind = typeof record.content_kind === 'string' && record.content_kind.trim() ? record.content_kind.trim() : '';
    const urlPart = typeof record.url === 'string' && record.url.trim() ? formatUrlHostPath(record.url, 32) : '';
    const head = title ? `「${title.length > 34 ? `${title.slice(0, 34)}…` : title}」` : urlPart;
    if (head) return kind ? `${head} · ${kind}` : head;
  }
  if (toolName === 'search_book_source' && typeof record.query === 'string' && record.query.trim()) {
    const q = record.query.trim().replace(/\s+/g, ' ');
    const shortQ = q.length > 36 ? `${q.slice(0, 36)}…` : q;
    const pluginTag = typeof record.plugin_id === 'string' && record.plugin_id.trim()
      ? `${record.plugin_id.trim()} · `
      : '';
    return `${pluginTag}「${shortQ}」`;
  }
  if (toolName === 'download_book_from_source') {
    const target = (typeof record.title === 'string' && record.title.trim())
      || (typeof record.external_id === 'string' && record.external_id.trim())
      || '';
    const pluginTag = typeof record.plugin_id === 'string' && record.plugin_id.trim()
      ? `${record.plugin_id.trim()} · `
      : '';
    if (target) return `${pluginTag}${target.length > 40 ? `${target.slice(0, 40)}…` : target}`;
  }
  if (toolName === 'lookup_plugin_dictionary' && typeof record.term === 'string' && record.term.trim()) {
    const t = record.term.trim();
    return `「${t.length > 36 ? `${t.slice(0, 36)}…` : t}」`;
  }
  if (toolName === 'web_fetch' && typeof record.url === 'string' && record.url.trim()) {
    return formatUrlHostPath(record.url);
  }
  return Object.entries(record)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .slice(0, 3)
    .map(([k, v]) => {
      const s = typeof v === 'string' ? v : JSON.stringify(v);
      return `${k}=${s.length > 22 ? s.slice(0, 22) + '…' : s}`;
    })
    .join(' · ');
}

/**
 * Live execution tracer streaming tool & retrieval spans to the Plip Agent UI timeline.
 */
export class PlipStepTracer {
  private steps: AgentToolStep[] = [];
  private runIndex = new Map<string, { stepIdx: number; startMs: number }>();
  private toolLabels: Record<string, string>;
  private onChange: (steps: AgentToolStep[]) => void;

  constructor(toolLabels: Record<string, string>, onChange: (steps: AgentToolStep[]) => void) {
    this.toolLabels = toolLabels;
    this.onChange = onChange;
  }

  getSteps(): AgentToolStep[] {
    return [...this.steps];
  }

  private emit() {
    this.onChange([...this.steps]);
  }

  startRetriever(query: string): string {
    const runId = uid('ret');
    const step: AgentToolStep = {
      id: runId,
      toolName: 'rag_retriever',
      toolLabel: translate("本地书库混合检索"),
      argsSummary: `query=${query.slice(0, 28)}${query.length > 28 ? '…' : ''}`,
      status: 'running',
    };
    const stepIdx = this.steps.push(step) - 1;
    this.runIndex.set(runId, { stepIdx, startMs: performance.now() });
    this.emit();
    return runId;
  }

  endRetriever(runId: string, hitCount: number) {
    const rec = this.runIndex.get(runId);
    if (!rec) return;
    this.steps[rec.stepIdx] = {
      ...this.steps[rec.stepIdx],
      status: 'done',
      durationMs: Math.max(1, Math.round(performance.now() - rec.startMs)),
      resultSummary: translate("召回 {length} 处原著片段", { length: hitCount }),
    };
    this.emit();
  }

  errorRetriever(runId: string, err: unknown) {
    const rec = this.runIndex.get(runId);
    if (!rec) return;
    this.steps[rec.stepIdx] = {
      ...this.steps[rec.stepIdx],
      status: 'error',
      durationMs: Math.max(1, Math.round(performance.now() - rec.startMs)),
      resultSummary: (err instanceof Error ? err.message : String(err)).slice(0, 80),
    };
    this.emit();
  }

  startTool(toolName: string, args: unknown): string {
    const runId = uid('tool');
    const cleanSummary = formatToolArgsSummary(toolName, args);
    const step: AgentToolStep = {
      id: runId,
      toolName,
      toolLabel: localizeLabel(this.toolLabels[toolName] ?? toolName),
      argsSummary: cleanSummary || translate("默认参数"),
      status: 'running',
    };
    const stepIdx = this.steps.push(step) - 1;
    this.runIndex.set(runId, { stepIdx, startMs: performance.now() });
    this.emit();
    return runId;
  }

  endTool(runId: string, output: unknown, updatedArgs?: unknown) {
    const rec = this.runIndex.get(runId);
    if (!rec) return;
    const durationMs = Math.max(1, Math.round(performance.now() - rec.startMs));
    let status: AgentToolStep['status'] = 'done';
    let resultSummary: string | undefined;

    const text = typeof output === 'string' ? output : JSON.stringify(output ?? '');
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error || parsed?.ok === false || parsed?.opened === false || parsed?.saved === false) {
        status = 'error';
        resultSummary = parsed.error || parsed._summary;
      } else if (typeof parsed?._summary === 'string') {
        resultSummary = parsed._summary;
      } else {
        resultSummary = translate("工具执行完成");
      }
    } catch {
      resultSummary = text.slice(0, 42) || translate("工具执行完成");
    }
    const prev = this.steps[rec.stepIdx];
    const nextArgsSummary = updatedArgs ? formatToolArgsSummary(prev.toolName, updatedArgs) : '';
    this.steps[rec.stepIdx] = {
      ...prev,
      ...(nextArgsSummary ? { argsSummary: nextArgsSummary } : {}),
      status,
      durationMs,
      resultSummary,
    };
    this.emit();
  }

  errorTool(runId: string, err: unknown) {
    const rec = this.runIndex.get(runId);
    if (!rec) return;
    this.steps[rec.stepIdx] = {
      ...this.steps[rec.stepIdx],
      status: 'error',
      durationMs: Math.max(1, Math.round(performance.now() - rec.startMs)),
      resultSummary: (err instanceof Error ? err.message : String(err)).slice(0, 80),
    };
    this.emit();
  }
}

/**
 * Streams a RAG-grounded completion using Vercel AI SDK `streamText`
 * (used by the Reader AI companion and as fallback when a custom endpoint rejects tool calls).
 */
export async function streamRagCompletion(params: {
  aiSettings: AiSettings;
  search: (query: string) => Promise<RagSearchResult[]>;
  systemGuidance: string;
  question: string;
  extraContext?: string;
  tracer?: PlipStepTracer;
  signal?: AbortSignal;
  onToken?: (delta: string) => void;
}): Promise<string> {
  const {
    aiSettings,
    search,
    systemGuidance,
    question,
    extraContext,
    tracer,
    signal,
    onToken,
  } = params;

  const retrieverRun = tracer?.startRetriever(question);
  let hits: RagSearchResult[];
  try {
    hits = await search(question);
    if (retrieverRun) tracer?.endRetriever(retrieverRun, hits.length);
  } catch (err) {
    if (retrieverRun) tracer?.errorRetriever(retrieverRun, err);
    throw err;
  }

  const ragContext = hits.length === 0
    ? translate("（书库中未检索到相关原文。）")
    : hits
        .map((h, i) =>
          translate("[{value1}] 《{bookTitle}》· {chapterTitle}（相关度 {value4}%）\n{value5}", {
            value1: i + 1,
            bookTitle: h.bookTitle,
            chapterTitle: h.chapterTitle,
            value4: Math.round(h.score * 100),
            value5: ragModelPassage(h, 650),
          })
        )
        .join('\n\n');

  const prompt = translate("【参考原文】\n{ragContext}\n{extraContext}\n\n【用户问题】\n{question}", {
    ragContext,
    extraContext: extraContext ? translate("\n【当前阅读上下文】\n{extraContext}", { extraContext }) : '',
    question,
  });

  const resolved = createChatLanguageModel(aiSettings, { temperature: 0.55 });
  const result = streamText({
    model: resolved.model,
    system: systemGuidance,
    prompt,
    temperature: resolved.temperature,
    maxOutputTokens: resolved.maxOutputTokens,
    maxRetries: resolved.maxRetries,
    providerOptions: resolved.providerOptions,
    abortSignal: signal,
  });

  let full = '';
  for await (const delta of result.textStream) {
    if (delta) {
      full += delta;
      onToken?.(delta);
    }
  }
  return full;
}
