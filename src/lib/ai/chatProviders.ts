import type { AiSettings, ApiChatProvider, ChatProvider, ModelEndpoint } from '../../types/book';
import { isTauriApp } from '../native/tauriBridge';

export const chatProviderPresets = {
  'openai-api': {
    label: 'OpenAI', bases: ['https://api.openai.com/v1'], models: ['gpt-5-mini'],
  },
  'glm-api': {
    label: 'GLM', bases: ['https://open.bigmodel.cn/api/paas/v4', 'https://api.z.ai/api/paas/v4'],
    models: ['glm-5.3', 'glm-4.7'],
  },
  'minimax-api': {
    label: 'MiniMax', bases: ['https://api.minimax.io/v1', 'https://api.minimax.cn/v1'],
    models: ['MiniMax-M3.1-Flash', 'MiniMax-M3'],
  },
  'kimi-api': {
    label: 'Kimi', bases: ['https://api.moonshot.cn/v1', 'https://api.moonshot.ai/v1'],
    models: ['kimi-k3.1-pro', 'kimi-k2.5'],
  },
  'gemini-api': {
    label: 'Gemini', bases: ['https://generativelanguage.googleapis.com/v1beta/openai'],
    models: ['gemini-3.8-flash'],
  },
  'claude-api': {
    label: 'Claude', bases: ['https://api.anthropic.com/v1'],
    models: ['claude-sonnet-4-6', 'claude-sonnet-5-5'],
  },
  'deepseek-api': {
    label: 'DeepSeek', bases: ['https://api.deepseek.com'],
    models: ['deepseek-flash', 'deepseek-v4-pro'],
  },
  'qwen-api': {
    label: 'Qwen', bases: ['https://dashscope.aliyuncs.com/compatible-mode/v1', 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1'],
    models: ['qwen-plus', 'qwen3.7-plus'],
  },
  'mistral-api': {
    label: 'Mistral', bases: ['https://api.mistral.ai/openai/v1'], models: ['mistral-small-latest'],
  },
} as const satisfies Record<ApiChatProvider, { label: string; bases: string[]; models: string[] }>;

export function apiChatProvider(provider?: ChatProvider): ApiChatProvider | null {
  return provider && Object.hasOwn(chatProviderPresets, provider) ? provider as ApiChatProvider : null;
}

export function chatEndpoint(settings: AiSettings, provider = apiChatProvider(settings.chatProvider)): ModelEndpoint {
  if (!provider) return settings;
  const preset = chatProviderPresets[provider];
  return settings.savedChatProviders?.[provider] ?? {
    apiKey: '', baseUrl: preset.bases[0], model: preset.models[0],
  };
}

export function officialChatBase(provider: ApiChatProvider, address: string) {
  const base = address.trim().replace(/\/+$/, '');
  return chatProviderPresets[provider].bases.some(item => item === base);
}

export function providerModelsUrl(provider: ApiChatProvider, base: string) {
  return provider === 'mistral-api' ? 'https://api.mistral.ai/v1/models' : base.trim().replace(/\/+$/, '') + '/models';
}

export function providerFetch(provider: ApiChatProvider, endpoint: ModelEndpoint): typeof fetch {
  const base = endpoint.baseUrl.trim().replace(/\/+$/, '');
  return async (input, init) => {
    const request = new Request(input, init);
    const allowed = request.method === 'GET' && request.url === providerModelsUrl(provider, base)
      || request.method === 'POST' && request.url === base + (provider === 'openai-api' ? '/responses' : '/chat/completions');
    if (!officialChatBase(provider, base) || !allowed) throw new Error('Invalid model provider endpoint');
    const headers = new Headers(request.headers);
    if (provider === 'claude-api' && request.method === 'GET') {
      headers.delete('Authorization');
      headers.set('x-api-key', endpoint.apiKey.trim());
      headers.set('anthropic-version', '2023-06-01');
    } else {
      headers.set('Authorization', 'Bearer ' + endpoint.apiKey.trim());
    }
    const options = { headers, signal: request.signal, redirect: 'error' as const };
    if (!isTauriApp()) return fetch(request, options);
    const { fetch: nativeFetch } = await import('@tauri-apps/plugin-http');
    return nativeFetch(request, { ...options, maxRedirections: 0, connectTimeout: 12_000 });
  };
}
