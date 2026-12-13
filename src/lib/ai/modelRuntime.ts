import { createOpenAI } from '@ai-sdk/openai';
import { streamText, type EmbeddingModel, type LanguageModel } from 'ai';
import { magpieBaseUrl, chatFetch } from './magpie';
import { chatGptFetch, createGeminiFetch, GEMINI_SDK_BASE, retainToolHistory } from './chatgptConnection';
import { apiChatProvider, chatEndpoint, providerFetch } from './chatProviders';
import { miniMaxFetch, miniMaxSdkBase } from './miniMaxConnection';
import { claudeFetch, claudeSdkBase } from './claudeConnection';
import { createCliModelFetch, cliModelBase, cliModelProvider } from './cliModelConnection';
import { chatModelName, embeddingKey, isLocalEmbeddingAddress, missingChatField, serviceOrigin } from './modelSettings';
import { localizeLabel, translate } from '../i18n';
import type { AgentToolStep, AiSettings, RagSearchResult } from '../../types/book';
import { ragModelPassage } from './ragEvidence';
import { uid } from '../utils';

export interface ResolvedChatModel {
  model: LanguageModel;
  temperature?: number;
  maxOutputTokens?: number;
  maxRetries: number;
  providerOptions?: { openai: { store: boolean } };
}

function withJsonBodyPatch(baseFetch: typeof fetch, patch: Record<string, unknown>): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    const body = await request.json() as Record<string, unknown>;
    return baseFetch(request.url, {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
      body: JSON.stringify({ ...body, ...patch }),
    });
  };
}

/**
 * Resolves a browser/WKWebView-safe Vercel AI SDK LanguageModel backed by Plip's
 * native OAuth, CLI, Magpie, or custom OpenAI-compatible transports.
 */
export function createChatLanguageModel(
  aiSettings: AiSettings,
  options?: { temperature?: number }
): ResolvedChatModel {
  const missing = missingChatField(aiSettings);
  if (missing === 'baseUrl') throw new Error(translate("请先在 AI 设置中填写有效的 API Base URL"));
  if (missing === 'apiKey') throw new Error(translate("请填写模型 API Key。"));
  if (missing === 'model') throw new Error(translate("请在 AI 设置中填写模型名称。"));

  const cliProvider = cliModelProvider(aiSettings.chatProvider);
  if (cliProvider) {
    const provider = createOpenAI({
      baseURL: cliModelBase,
      apiKey: 'native-oauth',
      fetch: createCliModelFetch(cliProvider),
    });
    return {
      model: provider.chat(chatModelName(aiSettings)),
      maxRetries: 0,
    };
  }

  if (aiSettings.chatProvider === 'minimax-account' || aiSettings.chatProvider === 'claude-account') {
    const claude = aiSettings.chatProvider === 'claude-account';
    const provider = createOpenAI({
      baseURL: claude ? claudeSdkBase : miniMaxSdkBase,
      apiKey: 'native-oauth',
      fetch: claude ? claudeFetch : miniMaxFetch,
    });
    return {
      model: provider.chat(chatModelName(aiSettings)),
      maxRetries: 0,
    };
  }

  if (aiSettings.chatProvider === 'gemini') {
    const provider = createOpenAI({
      baseURL: GEMINI_SDK_BASE,
      apiKey: 'native-oauth',
      fetch: createGeminiFetch(),
    });
    return {
      model: provider.chat(chatModelName(aiSettings)),
      maxRetries: 0,
    };
  }

  if (aiSettings.chatProvider === 'chatgpt') {
    const provider = createOpenAI({
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'native-oauth',
      fetch: chatGptFetch,
    });
    return {
      model: provider.responses(chatModelName(aiSettings)),
      maxRetries: 0,
      providerOptions: { openai: { store: false } },
    };
  }

  const apiProvider = apiChatProvider(aiSettings.chatProvider);
  if (apiProvider) {
    const endpoint = chatEndpoint(aiSettings, apiProvider);
    const baseURL = endpoint.baseUrl.trim().replace(/\/+$/, '');
    const transport = providerFetch(apiProvider, endpoint);
    const useResponsesApi = apiProvider === 'openai-api';
    let fetchChat: typeof fetch = useResponsesApi
      ? transport
      : retainToolHistory(
          (request, body) => transport(request.url, {
            method: request.method,
            headers: request.headers,
            signal: request.signal,
            body: JSON.stringify(body),
          }),
          apiProvider === 'gemini-api' ? 'gemini' : 'reasoning',
        );
    if (apiProvider === 'minimax-api') {
      fetchChat = withJsonBodyPatch(fetchChat, { reasoning_split: true });
    }
    const provider = createOpenAI({
      baseURL,
      apiKey: endpoint.apiKey.trim(),
      fetch: fetchChat,
    });
    const modelId = endpoint.model.trim();
    return {
      model: useResponsesApi ? provider.responses(modelId) : provider.chat(modelId),
      maxRetries: 0,
      ...(apiProvider === 'claude-api' ? { maxOutputTokens: 4096 } : {}),
      ...(useResponsesApi ? { providerOptions: { openai: { store: false } } } : {}),
    };
  }

  const loopback = magpieBaseUrl(aiSettings.baseUrl);
  const baseURL = loopback ?? aiSettings.baseUrl.trim().replace(/\/+$/, '');
  const apiKey = aiSettings.apiKey.trim();
  const provider = createOpenAI({
    baseURL,
    // The SDK requires a non-empty value; chatFetch strips Authorization for keyless endpoints.
    apiKey: apiKey || 'unused',
    fetch: chatFetch(apiKey, Boolean(loopback)),
  });

  return {
    model: provider.chat(aiSettings.model.trim()),
    temperature: options?.temperature ?? 0.4,
    maxRetries: 1,
  };
}

/**
 * Resolves a browser/WKWebView-safe Vercel AI SDK EmbeddingModel for compatible /v1/embeddings endpoints.
 */
export function createEmbeddingModel(aiSettings: AiSettings): EmbeddingModel {
  const baseURL = (aiSettings.embeddingBaseUrl || '').trim().replace(/\/+$/, '');
  const model = (aiSettings.embeddingModel || '').trim();
  const apiKey = embeddingKey(aiSettings);

  if (!serviceOrigin(baseURL) || !model) {
    throw new Error(translate("请先配置有效的向量 Embedding 接口地址与模型名"));
  }
  if (!apiKey && !isLocalEmbeddingAddress(baseURL)) {
    throw new Error(translate("请填写向量 API Key，或切换到本地检索。"));
  }

  const provider = createOpenAI({
    baseURL,
    apiKey: apiKey || 'unused',
    ...(apiKey ? {} : { fetch: chatFetch('', false) }),
  });
  return provider.embeddingModel(model);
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
