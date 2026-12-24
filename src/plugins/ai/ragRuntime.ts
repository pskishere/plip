import { streamText } from 'ai';
import { createChatLanguageModel } from '../../lib/ai/modelRuntime';
import { localizeLabel, translate } from './i18n';
import { uid } from '../../lib/utils';
import type { AgentToolStep, AiSettings, RagSearchResult } from '../../types/book';
import { ragModelPassage } from './ragEvidence';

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
    const step = this.steps[rec.stepIdx];
    step.status = 'done';
    step.durationMs = Math.max(1, Math.round(performance.now() - rec.startMs));
    step.resultSummary = translate("召回 {length} 处原著片段", { length: hitCount });
    this.emit();
  }

  errorRetriever(runId: string, err: unknown) {
    const rec = this.runIndex.get(runId);
    if (!rec) return;
    const step = this.steps[rec.stepIdx];
    step.status = 'error';
    step.durationMs = Math.max(1, Math.round(performance.now() - rec.startMs));
    step.resultSummary = (err instanceof Error ? err.message : String(err)).slice(0, 80);
    this.emit();
  }

  startTool(toolName: string, args: unknown): string {
    const runId = uid('tool');
    let cleanSummary = '';
    if (args && typeof args === 'object') {
      cleanSummary = Object.entries(args as Record<string, unknown>)
        .filter(([, v]) => v !== undefined && v !== null && v !== '')
        .slice(0, 3)
        .map(([k, v]) => {
          const s = typeof v === 'string' ? v : JSON.stringify(v);
          return `${k}=${s.length > 22 ? s.slice(0, 22) + '…' : s}`;
        })
        .join(' · ');
    }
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

  endTool(runId: string, output: unknown) {
    const rec = this.runIndex.get(runId);
    if (!rec) return;
    const step = this.steps[rec.stepIdx];
    step.status = 'done';
    step.durationMs = Math.max(1, Math.round(performance.now() - rec.startMs));

    const text = typeof output === 'string' ? output : JSON.stringify(output ?? '');
    try {
      const parsed = JSON.parse(text);
      if (parsed?.error || parsed?.ok === false || parsed?.opened === false || parsed?.saved === false) {
        step.status = 'error';
        step.resultSummary = parsed.error || parsed._summary;
      } else if (typeof parsed?._summary === 'string') {
        step.resultSummary = parsed._summary;
      } else {
        step.resultSummary = translate("工具执行完成");
      }
    } catch {
      step.resultSummary = text.slice(0, 42) || translate("工具执行完成");
    }
    this.emit();
  }

  errorTool(runId: string, err: unknown) {
    const rec = this.runIndex.get(runId);
    if (!rec) return;
    const step = this.steps[rec.stepIdx];
    step.status = 'error';
    step.durationMs = Math.max(1, Math.round(performance.now() - rec.startMs));
    step.resultSummary = (err instanceof Error ? err.message : String(err)).slice(0, 80);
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
