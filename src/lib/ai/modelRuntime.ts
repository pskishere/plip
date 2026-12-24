import { createOpenAI } from '@ai-sdk/openai';
import type { EmbeddingModel, LanguageModel } from 'ai';
import { magpieBaseUrl, chatFetch } from './magpie';
import { chatGptFetch, createGeminiFetch, GEMINI_SDK_BASE, retainToolHistory } from './chatgptConnection';
import { apiChatProvider, chatEndpoint, providerFetch } from './chatProviders';
import { miniMaxFetch, miniMaxSdkBase } from './miniMaxConnection';
import { claudeFetch, claudeSdkBase } from './claudeConnection';
import { createCliModelFetch, cliModelBase, cliModelProvider } from './cliModelConnection';
import { chatModelName, embeddingKey, isLocalEmbeddingAddress, missingChatField, serviceOrigin } from './modelSettings';
import { translate } from '../i18n';
import type { AiSettings } from '../../types/book';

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
