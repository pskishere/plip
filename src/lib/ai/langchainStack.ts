import { magpieBaseUrl, chatFetch } from './magpie';
import { chatGptFetch, createGeminiFetch, GEMINI_SDK_BASE, retainToolHistory } from './chatgptConnection';
import { apiChatProvider, chatEndpoint, providerFetch } from './chatProviders';
import { miniMaxFetch, miniMaxSdkBase } from './miniMaxConnection';
import { claudeFetch, claudeSdkBase } from './claudeConnection';
import { createCliModelFetch, cliModelBase, cliModelProvider } from './cliModelConnection';
import { chatModelName, embeddingKey, isLocalEmbeddingAddress, missingChatField, serviceOrigin } from './modelSettings';
import { localizeLabel, translate } from '../i18n';
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { Document, type DocumentInterface } from '@langchain/core/documents';
import { StringOutputParser } from '@langchain/core/output_parsers';
import { ChatPromptTemplate } from '@langchain/core/prompts';
import { BaseRetriever, type BaseRetrieverInput } from '@langchain/core/retrievers';
import { RunnablePassthrough, RunnableSequence } from '@langchain/core/runnables';
import { ChatOpenAI, OpenAIEmbeddings } from '@langchain/openai';
import { RecursiveCharacterTextSplitter } from '@langchain/textsplitters';
import type { AgentToolStep, AiSettings, RagSearchResult } from '../../types/book';
import { ragModelPassage } from './ragEvidence';
import { uid } from '../utils';

export interface RagDocumentMetadata {
  source?: RagSearchResult['source'];
  chunkId: string;
  bookId: string;
  bookTitle: string;
  chapterIndex: number;
  chapterTitle: string;
  blockStart: number;
  blockEnd: number;
  snippet: string;
  score: number;
  bm25Score: number;
  vectorScore?: number | null;
  matchMode: string;
  matchedTerms: string[];
}

/**
 * Creates a browser/WKWebView-safe LangChain ChatOpenAI instance
 * supporting OpenAI, DeepSeek, Moonshot Kimi, SiliconFlow, Ollama, or any compatible endpoint.
 */
export function createLangChainChatModel(
  aiSettings: AiSettings,
  options?: { temperature?: number; streaming?: boolean }
): ChatOpenAI {
  const missing = missingChatField(aiSettings);
  if (missing === 'baseUrl') throw new Error(translate("请先在 AI 设置中填写有效的 API Base URL"));
  if (missing === 'apiKey') throw new Error(translate("请填写模型 API Key。"));
  if (missing === 'model') throw new Error(translate("请在 AI 设置中填写模型名称。"));
  const cliProvider = cliModelProvider(aiSettings.chatProvider);
  if (cliProvider) {
    return new ChatOpenAI({
      model: chatModelName(aiSettings),
      apiKey: 'native-oauth',
      streaming: Boolean(options?.streaming),
      streamUsage: false,
      maxRetries: 0,
      configuration: { baseURL: cliModelBase, dangerouslyAllowBrowser: true, fetch: createCliModelFetch(cliProvider) },
    });
  }
  if (aiSettings.chatProvider === 'minimax-account' || aiSettings.chatProvider === 'claude-account') {
    const claude = aiSettings.chatProvider === 'claude-account';
    return new ChatOpenAI({
      model: chatModelName(aiSettings),
      apiKey: 'native-oauth',
      streaming: Boolean(options?.streaming),
      streamUsage: false,
      maxRetries: 0,
      configuration: {
        baseURL: claude ? claudeSdkBase : miniMaxSdkBase,
        dangerouslyAllowBrowser: true,
        fetch: claude ? claudeFetch : miniMaxFetch,
      },
    });
  }
  if (aiSettings.chatProvider === 'gemini') {
    return new ChatOpenAI({
      model: chatModelName(aiSettings),
      apiKey: 'native-oauth',
      streaming: true,
      streamUsage: false,
      maxRetries: 0,
      configuration: {
        baseURL: GEMINI_SDK_BASE,
        dangerouslyAllowBrowser: true,
        fetch: createGeminiFetch(),
      },
    });
  }
  if (aiSettings.chatProvider === 'chatgpt') {
    return new ChatOpenAI({
      model: chatModelName(aiSettings),
      // The native transport attaches the active OAuth credential to this fixed destination.
      apiKey: 'native-oauth',
      useResponsesApi: true,
      streaming: true,
      maxRetries: 0,
      zdrEnabled: true,
      configuration: {
        baseURL: 'https://api.openai.com/v1',
        dangerouslyAllowBrowser: true,
        fetch: chatGptFetch,
      },
    });
  }
  const provider = apiChatProvider(aiSettings.chatProvider);
  if (provider) {
    const endpoint = chatEndpoint(aiSettings, provider);
    const baseURL = endpoint.baseUrl.trim().replace(/\/+$/, '');
    const transport = providerFetch(provider, endpoint);
    const useResponsesApi = provider === 'openai-api';
    const fetchChat = useResponsesApi ? transport : retainToolHistory(
      (request, body) => transport(request.url, {
        method: request.method,
        headers: request.headers,
        signal: request.signal,
        body: JSON.stringify(body),
      }),
      provider === 'gemini-api' ? 'gemini' : 'reasoning',
    );
    return new ChatOpenAI({
      model: endpoint.model.trim(),
      apiKey: endpoint.apiKey.trim(),
      useResponsesApi,
      zdrEnabled: useResponsesApi,
      streaming: useResponsesApi || Boolean(options?.streaming),
      streamUsage: false,
      maxRetries: 0,
      ...(provider === 'claude-api' ? { maxTokens: 4096 } : {}),
      ...(provider === 'minimax-api' ? { modelKwargs: { reasoning_split: true } } : {}),
      configuration: { baseURL, dangerouslyAllowBrowser: true, fetch: fetchChat },
    });
  }
  const loopback = magpieBaseUrl(aiSettings.baseUrl);
  const baseURL = loopback ?? aiSettings.baseUrl.trim().replace(/\/+$/, '');
  const apiKey = aiSettings.apiKey.trim();

  return new ChatOpenAI({
    model: aiSettings.model.trim(),
    // The SDK requires a nonempty value. chatFetch omits authorization for keyless endpoints.
    apiKey: apiKey || 'unused',
    temperature: options?.temperature ?? 0.4,
    streaming: options?.streaming ?? false,
    maxRetries: 1,
    configuration: {
      baseURL,
      dangerouslyAllowBrowser: true,
      fetch: chatFetch(apiKey, Boolean(loopback)),
    },
  });
}

/**
 * Creates a browser/WKWebView-safe LangChain OpenAIEmbeddings instance
 * supporting compatible /v1/embeddings endpoints.
 */
export function createLangChainEmbeddings(aiSettings: AiSettings): OpenAIEmbeddings {
  const baseURL = (aiSettings.embeddingBaseUrl || '').trim().replace(/\/+$/, '');
  const model = (aiSettings.embeddingModel || '').trim();
  const apiKey = embeddingKey(aiSettings);

  if (!serviceOrigin(baseURL) || !model) {
    throw new Error(translate("请先配置有效的向量 Embedding 接口地址与模型名"));
  }
  if (!apiKey && !isLocalEmbeddingAddress(baseURL)) {
    throw new Error(translate("请填写向量 API Key，或切换到本地检索。"));
  }

  return new OpenAIEmbeddings({
    model,
    apiKey: apiKey || 'unused',
    maxRetries: 1,
    configuration: {
      baseURL,
      dangerouslyAllowBrowser: true,
      ...(apiKey ? {} : { fetch: chatFetch('', false) }),
    },
  });
}

/**
 * Chinese-aware LangChain RecursiveCharacterTextSplitter for clean semantic Document splitting.
 */
export async function splitTextWithLangChain(
  text: string,
  metadata: Record<string, unknown> = {},
  options?: { chunkSize?: number; chunkOverlap?: number }
): Promise<Document[]> {
  const splitter = new RecursiveCharacterTextSplitter({
    chunkSize: options?.chunkSize ?? 420,
    chunkOverlap: options?.chunkOverlap ?? 64,
    separators: ['\n\n', '\n', '。', '！', '？', '；', '，', ' ', ''],
  });
  return splitter.createDocuments([text], [metadata]);
}

export interface PlipSqliteRetrieverParams extends BaseRetrieverInput {
  searchFn: (query: string) => Promise<RagSearchResult[]>;
  onHits?: (hits: RagSearchResult[]) => void;
}

/**
 * Genuine LangChain BaseRetriever backed by our native Rust SQLite Hybrid BM25 + Vector RRF engine.
 * Plugs directly into LCEL RunnableSequence chains and LangChain Callback Tracers.
 */
export class PlipSqliteRetriever extends BaseRetriever {
  lc_namespace = ['plip', 'retrievers', 'sqlite_hybrid'];

  private searchFn: (query: string) => Promise<RagSearchResult[]>;
  private onHits?: (hits: RagSearchResult[]) => void;

  constructor(params: PlipSqliteRetrieverParams) {
    super(params);
    this.searchFn = params.searchFn;
    this.onHits = params.onHits;
  }

  async _getRelevantDocuments(query: string): Promise<Document<RagDocumentMetadata>[]> {
    const hits = await this.searchFn(query);
    this.onHits?.(hits);
    return hits.map(
      (h) =>
        new Document<RagDocumentMetadata>({
          pageContent: h.content,
          metadata: {
            chunkId: h.chunkId,
            source: h.source,
            bookId: h.bookId,
            bookTitle: h.bookTitle,
            chapterIndex: h.chapterIndex,
            chapterTitle: h.chapterTitle,
            blockStart: h.blockStart,
            blockEnd: h.blockEnd,
            snippet: h.snippet,
            score: h.score,
            bm25Score: h.bm25Score,
            vectorScore: h.vectorScore,
            matchMode: h.matchMode,
            matchedTerms: h.matchedTerms,
          },
        })
    );
  }
}

export function documentToRagResult(doc: DocumentInterface): RagSearchResult {
  const m = doc.metadata as unknown as RagDocumentMetadata;
  return {
    chunkId: m.chunkId,
    source: m.source,
    bookId: m.bookId,
    bookTitle: m.bookTitle,
    chapterIndex: m.chapterIndex,
    chapterTitle: m.chapterTitle,
    blockStart: m.blockStart,
    blockEnd: m.blockEnd,
    content: doc.pageContent,
    snippet: m.snippet,
    score: m.score,
    bm25Score: m.bm25Score,
    vectorScore: m.vectorScore,
    matchMode: m.matchMode,
    matchedTerms: m.matchedTerms ?? [],
  };
}

/**
 * Genuine LangChain BaseCallbackHandler that captures live Retriever, Tool, and ChatModel spans
 * and streams them directly into the Plip AI Agent UI trace panel.
 */
export class PlipCallbackTracer extends BaseCallbackHandler {
  name = 'plip_langchain_tracer';

  private steps: AgentToolStep[] = [];
  private runIndex = new Map<string, { stepIdx: number; startMs: number }>();
  private toolLabels: Record<string, string>;
  private onChange: (steps: AgentToolStep[]) => void;

  constructor(toolLabels: Record<string, string>, onChange: (steps: AgentToolStep[]) => void) {
    super();
    this.toolLabels = toolLabels;
    this.onChange = onChange;
  }

  getSteps(): AgentToolStep[] {
    return [...this.steps];
  }

  private emit() {
    this.onChange([...this.steps]);
  }

  async handleRetrieverStart(
    _retriever: { id?: string[]; name?: string },
    query: string,
    runId: string
  ) {
    const step: AgentToolStep = {
      id: uid('lc_ret'),
      toolName: 'langchain_retriever',
      toolLabel: translate("本地书库混合检索"),
      argsSummary: `query=${query.slice(0, 28)}${query.length > 28 ? '…' : ''}`,
      status: 'running',
    };
    const stepIdx = this.steps.push(step) - 1;
    this.runIndex.set(runId, { stepIdx, startMs: performance.now() });
    this.emit();
  }

  async handleRetrieverEnd(documents: Document[], runId: string) {
    const rec = this.runIndex.get(runId);
    if (!rec) return;
    const step = this.steps[rec.stepIdx];
    step.status = 'done';
    step.durationMs = Math.max(1, Math.round(performance.now() - rec.startMs));
    step.resultSummary = translate("召回 {length} 处原著片段", { length: documents.length });
    this.emit();
  }

  async handleRetrieverError(err: Error, runId: string) {
    const rec = this.runIndex.get(runId);
    if (!rec) return;
    const step = this.steps[rec.stepIdx];
    step.status = 'error';
    step.durationMs = Math.max(1, Math.round(performance.now() - rec.startMs));
    step.resultSummary = err.message.slice(0, 80);
    this.emit();
  }

  async handleToolStart(
    tool: { id?: string[]; name?: string },
    input: string,
    runId: string,
    _parentRunId?: string,
    _tags?: string[],
    _metadata?: Record<string, unknown>,
    runName?: string
  ) {
    const rawName = runName || tool.name || tool.id?.[tool.id.length - 1] || 'tool';
    let cleanSummary = input;
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === 'object') {
        cleanSummary = Object.entries(parsed)
          .filter(([, v]) => v !== undefined && v !== null && v !== '')
          .slice(0, 3)
          .map(([k, v]) => {
            const s = typeof v === 'string' ? v : JSON.stringify(v);
            return `${k}=${s.length > 22 ? s.slice(0, 22) + '…' : s}`;
          })
          .join(' · ');
      }
    } catch {
      cleanSummary = input.slice(0, 48);
    }

    const step: AgentToolStep = {
      id: uid('lc_tool'),
      toolName: rawName,
      toolLabel: localizeLabel(this.toolLabels[rawName] ?? rawName),
      argsSummary: cleanSummary || translate("默认参数"),
      status: 'running',
    };
    const stepIdx = this.steps.push(step) - 1;
    this.runIndex.set(runId, { stepIdx, startMs: performance.now() });
    this.emit();
  }

  async handleToolEnd(output: unknown, runId: string) {
    const rec = this.runIndex.get(runId);
    if (!rec) return;
    const step = this.steps[rec.stepIdx];
    step.status = 'done';
    step.durationMs = Math.max(1, Math.round(performance.now() - rec.startMs));

    const text =
      typeof output === 'string'
        ? output
        : typeof output === 'object' && output && 'content' in output
        ? String((output as { content: unknown }).content)
        : '';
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

  async handleToolError(err: Error, runId: string) {
    const rec = this.runIndex.get(runId);
    if (!rec) return;
    const step = this.steps[rec.stepIdx];
    step.status = 'error';
    step.durationMs = Math.max(1, Math.round(performance.now() - rec.startMs));
    step.resultSummary = err.message.slice(0, 80);
    this.emit();
  }
}

/**
 * Genuine LangChain LCEL RAG Chain:
 * RunnablePassthrough.assign(context via PlipSqliteRetriever)
 *   -> ChatPromptTemplate
 *   -> ChatOpenAI (streaming)
 *   -> StringOutputParser
 */
export async function streamLangChainLcelRagChain(params: {
  aiSettings: AiSettings;
  retriever: PlipSqliteRetriever;
  systemGuidance: string;
  question: string;
  extraContext?: string;
  callbacks?: BaseCallbackHandler[];
  signal?: AbortSignal;
  onToken?: (delta: string) => void;
}): Promise<string> {
  const {
    aiSettings,
    retriever,
    systemGuidance,
    question,
    extraContext,
    callbacks,
    signal,
    onToken,
  } = params;

  const chatModel = createLangChainChatModel(aiSettings, {
    temperature: 0.55,
    streaming: true,
  });

  const prompt = ChatPromptTemplate.fromMessages([
    ['system', '{systemGuidance}'],
    ['human', translate("【参考原文】\n{ragContext}\n{extraContext}\n\n【用户问题】\n{question}")],
  ]);

  type LcelInput = {
    systemGuidance: string;
    question: string;
    extraContext: string;
  };

  const ragChain = RunnableSequence.from<LcelInput, string>([
    RunnablePassthrough.assign({
      ragContext: async (input: LcelInput) => {
        const docs = await retriever.invoke(input.question, { callbacks, signal });
        if (docs.length === 0) return translate("（书库中未检索到相关原文。）");
        return docs
          .map((d, i) => {
            const m = d.metadata as unknown as RagDocumentMetadata;
            return translate("[{value1}] 《{bookTitle}》· {chapterTitle}（相关度 {value4}%）\n{value5}", { value1: i + 1, bookTitle: m.bookTitle, chapterTitle: m.chapterTitle, value4: Math.round(m.score * 100), value5: ragModelPassage(documentToRagResult(d), 650) });
          })
          .join('\n\n');
      },
    }),
    prompt,
    chatModel,
    new StringOutputParser(),
  ]);

  let full = '';
  const stream = await ragChain.stream(
    {
      systemGuidance,
      question,
      extraContext: extraContext ? translate("\n【当前阅读上下文】\n{extraContext}", { extraContext }) : '',
    },
    { callbacks, signal }
  );

  for await (const chunk of stream) {
    if (chunk) {
      full += chunk;
      onToken?.(chunk);
    }
  }
  return full;
}
