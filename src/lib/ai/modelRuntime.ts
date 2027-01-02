import { createOpenAI, openaiModelCapabilities } from '@ai-sdk/openai';
import type { EmbeddingModel, LanguageModel, ToolSet } from 'ai';
import { magpieBaseUrl, chatFetch } from './magpie';
import { chatGptFetch, createGeminiFetch, GEMINI_SDK_BASE, retainToolHistory } from './chatgptConnection';
import { apiChatProvider, chatEndpoint, providerFetch } from './chatProviders';
import { miniMaxFetch, miniMaxSdkBase } from './miniMaxConnection';
import { claudeFetch, claudeSdkBase } from './claudeConnection';
import { createCliModelFetch, cliModelBase, cliModelProvider } from './cliModelConnection';
import { chatModelName, embeddingKey, isLocalEmbeddingAddress, missingChatField, serviceOrigin } from './modelSettings';
import { translate } from '../i18n';
import type { AiSettings } from '../../types/book';

export type ChatReasoningOption = 'none' | 'minimal' | 'default';

export interface ResolvedChatModel {
  model: LanguageModel;
  temperature?: number;
  maxOutputTokens?: number;
  maxRetries: number;
  nativeWebSearchTool?: ToolSet[string];
  nativeWebSearchMode?: 'openai_responses' | 'qwen_enable_search';
  providerOptions?: {
    openai: {
      store: boolean;
      reasoningEffort?: 'none' | 'minimal' | 'low' | 'medium' | 'high';
    };
  };
}

function withJsonBodyPatch(baseFetch: typeof fetch, patch: Record<string, unknown>): typeof fetch {
  return async (input, init) => {
    const request = new Request(input, init);
    if (request.method !== 'POST') return baseFetch(input, init);
    const body = await request.json() as Record<string, unknown>;
    return baseFetch(request.url, {
      method: request.method,
      headers: request.headers,
      signal: request.signal,
      body: JSON.stringify({ ...body, ...patch }),
    });
  };
}

function resolveOpenAiReasoningEffort(
  modelId: string,
  reasoning: ChatReasoningOption,
): 'none' | 'minimal' | 'low' | undefined {
  if (reasoning === 'default') return undefined;
  const normalized = modelId.trim();
  const caps = openaiModelCapabilities(normalized)?.endpoints.responses?.capabilities.reasoning;
  if (caps) {
    if (!caps.support) return undefined;
    const efforts = caps.efforts as readonly string[] | undefined;
    if (efforts?.length) {
      const preferred = reasoning === 'none'
        ? (['none', 'minimal', 'low'] as const)
        : (['minimal', 'low', 'none'] as const);
      for (const candidate of preferred) {
        if (efforts.includes(candidate)) return candidate;
      }
    }
    return 'minimal';
  }
  // Unlisted o1/o3/o4 reasoning models accept 'low' as their lowest effort.
  if (/^o[134](?:$|[-.])/.test(normalized)) return 'low';
  return 'minimal';
}

function resolveGeminiReasoningEffort(
  modelId: string,
  reasoning: ChatReasoningOption,
): 'none' | 'low' | undefined {
  if (reasoning === 'default') return undefined;
  const normalized = modelId.trim().replace(/^google\//i, '').toLowerCase();
  // gemini-2.5-flash* reliably accepts reasoning_effort: 'none' on AI Studio & Vertex
  // OpenAI-compatible endpoints. gemini-2.5-pro and Gemini 3.x/4.x models reject 'none'
  // (or 'minimal' on some variants) with HTTP 400, so clamp them to 'low' to minimize latency.
  if (reasoning === 'none' && /^gemini-2\.5-flash(?:$|[-.])/.test(normalized)) {
    return 'none';
  }
  if (/^gemini-(?:2\.5|3|4)(?:$|[-.])/.test(normalized)) {
    return 'low';
  }
  return undefined;
}

function supportsKimiThinkingToggle(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  return /^kimi-k(?:2\.5|[3-9])(?:$|[-.])/.test(normalized);
}

/**
 * Resolves a browser/WKWebView-safe Vercel AI SDK LanguageModel backed by Plip's
 * native OAuth, CLI, Magpie, or custom OpenAI-compatible transports.
 */
export function createChatLanguageModel(
  aiSettings: AiSettings,
  options?: { temperature?: number; reasoning?: 'none' | 'minimal' | 'default'; webSearch?: boolean }
): ResolvedChatModel {
  const missing = missingChatField(aiSettings);
  if (missing === 'baseUrl') throw new Error(translate("请先在 AI 设置中填写有效的 API Base URL"));
  if (missing === 'apiKey') throw new Error(translate("请填写模型 API Key。"));
  if (missing === 'model') throw new Error(translate("请在 AI 设置中填写模型名称。"));

  const reasoning: ChatReasoningOption = options?.reasoning ?? 'default';
  const requestedTemperature = options?.temperature;

  const cliProvider = cliModelProvider(aiSettings.chatProvider);
  if (cliProvider) {
    let fetchChat = createCliModelFetch(cliProvider);
    if (cliProvider === 'qwen-account' && reasoning === 'none') {
      fetchChat = withJsonBodyPatch(fetchChat, { enable_thinking: false });
    }
    const provider = createOpenAI({
      baseURL: cliModelBase,
      apiKey: 'native-oauth',
      fetch: fetchChat,
    });
    // Kimi reasoning/coding models may reject non-1.0 temperatures.
    const temperature = cliProvider === 'kimi-account' ? undefined : requestedTemperature;
    return {
      model: provider.chat(chatModelName(aiSettings)),
      ...(temperature !== undefined ? { temperature } : {}),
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
    const modelId = chatModelName(aiSettings);
    let fetchChat = createGeminiFetch();
    const geminiEffort = resolveGeminiReasoningEffort(modelId, reasoning);
    if (geminiEffort) {
      fetchChat = withJsonBodyPatch(fetchChat, { reasoning_effort: geminiEffort });
    }
    const provider = createOpenAI({
      baseURL: GEMINI_SDK_BASE,
      apiKey: 'native-oauth',
      fetch: fetchChat,
    });
    return {
      model: provider.chat(modelId),
      ...(requestedTemperature !== undefined ? { temperature: requestedTemperature } : {}),
      maxRetries: 0,
    };
  }

  if (aiSettings.chatProvider === 'chatgpt') {
    const modelId = chatModelName(aiSettings);
    const reasoningEffort = resolveOpenAiReasoningEffort(modelId, reasoning);
    const provider = createOpenAI({
      baseURL: 'https://api.openai.com/v1',
      apiKey: 'native-oauth',
      fetch: chatGptFetch,
    });
    return {
      model: provider.responses(modelId),
      maxRetries: 0,
      ...(options?.webSearch
        ? {
            nativeWebSearchTool: provider.tools.webSearch({ searchContextSize: 'medium' }),
            nativeWebSearchMode: 'openai_responses' as const,
          }
        : {}),
      providerOptions: {
        openai: {
          store: false,
          ...(reasoningEffort ? { reasoningEffort } : {}),
        },
      },
    };
  }

  const apiProvider = apiChatProvider(aiSettings.chatProvider);
  if (apiProvider) {
    const endpoint = chatEndpoint(aiSettings, apiProvider);
    const baseURL = endpoint.baseUrl.trim().replace(/\/+$/, '');
    const modelId = endpoint.model.trim();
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
    if (apiProvider === 'minimax-api' && reasoning !== 'none') {
      fetchChat = withJsonBodyPatch(fetchChat, { reasoning_split: true });
    }
    if (apiProvider === 'qwen-api') {
      const qwenPatch: Record<string, unknown> = {};
      if (reasoning === 'none') qwenPatch.enable_thinking = false;
      if (options?.webSearch) qwenPatch.enable_search = true;
      if (Object.keys(qwenPatch).length > 0) {
        fetchChat = withJsonBodyPatch(fetchChat, qwenPatch);
      }
    }
    if (apiProvider === 'glm-api' && reasoning === 'none') {
      fetchChat = withJsonBodyPatch(fetchChat, { thinking: { type: 'disabled' } });
    }
    if (apiProvider === 'kimi-api' && reasoning === 'none' && supportsKimiThinkingToggle(modelId)) {
      fetchChat = withJsonBodyPatch(fetchChat, { thinking: { type: 'disabled' } });
    }
    if (apiProvider === 'gemini-api') {
      const geminiEffort = resolveGeminiReasoningEffort(modelId, reasoning);
      if (geminiEffort) {
        fetchChat = withJsonBodyPatch(fetchChat, { reasoning_effort: geminiEffort });
      }
    }
    const provider = createOpenAI({
      baseURL,
      apiKey: endpoint.apiKey.trim(),
      fetch: fetchChat,
    });
    const reasoningEffort = useResponsesApi
      ? resolveOpenAiReasoningEffort(modelId, reasoning)
      : undefined;
    // Forward temperature on non-reasoning Chat Completions providers that support it;
    // omit on OpenAI Responses API (reasoning models reject temperature) and Kimi API
    // (Kimi K2.5 rejects non-1.0 temperature). MiniMax requires 0 < temperature <= 1.
    const temperature =
      useResponsesApi || apiProvider === 'kimi-api'
        ? undefined
        : apiProvider === 'minimax-api'
          ? (requestedTemperature !== undefined && requestedTemperature > 0 && requestedTemperature <= 1
              ? requestedTemperature
              : undefined)
          : requestedTemperature;
    return {
      model: useResponsesApi ? provider.responses(modelId) : provider.chat(modelId),
      ...(temperature !== undefined ? { temperature } : {}),
      maxRetries: 0,
      ...(apiProvider === 'claude-api' ? { maxOutputTokens: 4096 } : {}),
      ...(options?.webSearch && useResponsesApi
        ? {
            nativeWebSearchTool: provider.tools.webSearch({ searchContextSize: 'medium' }),
            nativeWebSearchMode: 'openai_responses' as const,
          }
        : options?.webSearch && apiProvider === 'qwen-api'
        ? { nativeWebSearchMode: 'qwen_enable_search' as const }
        : {}),
      ...(useResponsesApi
        ? {
            providerOptions: {
              openai: {
                store: false,
                ...(reasoningEffort ? { reasoningEffort } : {}),
              },
            },
          }
        : {}),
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
