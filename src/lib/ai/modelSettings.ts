import type { AiSettings } from '../../types/book';
import { apiChatProvider, chatEndpoint, officialChatBase } from './chatProviders';
import { miniMaxModels } from './miniMaxConnection';
import { cliModelAccounts, cliModelProvider } from './cliModelConnection';

export function serviceOrigin(address?: string) {
  if (!address || !/^https?:\/\//i.test(address.trim())) return null;
  try {
    const url = new URL(address);
    return url.username || url.password ? null : url.origin;
  } catch {
    return null;
  }
}

export function chatModelName(settings: AiSettings): string {
  const cliProvider = cliModelProvider(settings.chatProvider);
  if (cliProvider) return settings[cliModelAccounts[cliProvider].field]?.trim() || 'auto';
  if (settings.chatProvider === 'gemini') return settings.geminiModel?.trim() ?? '';
  if (settings.chatProvider === 'claude-account') return settings.claudeModel?.trim() ?? '';
  if (settings.chatProvider === 'minimax-account') return settings.miniMaxModel?.trim() || miniMaxModels[0];
  return settings.chatProvider === 'chatgpt' ? settings.chatGptModel?.trim() ?? '' : chatEndpoint(settings).model.trim();
}

export function missingChatField(settings: AiSettings): 'baseUrl' | 'model' | 'apiKey' | null {
  if (cliModelProvider(settings.chatProvider)) return null;
  if (settings.chatProvider === 'chatgpt' || settings.chatProvider === 'gemini' || settings.chatProvider === 'minimax-account' || settings.chatProvider === 'claude-account') return chatModelName(settings) ? null : 'model';
  const provider = apiChatProvider(settings.chatProvider);
  const endpoint = chatEndpoint(settings);
  if (!serviceOrigin(endpoint.baseUrl) || (provider && !officialChatBase(provider, endpoint.baseUrl))) return 'baseUrl';
  if (provider && !endpoint.apiKey.trim()) return 'apiKey';
  if (!endpoint.model.trim()) return 'model';
  return null;
}

function sharesChatOrigin(settings: AiSettings) {
  const origin = serviceOrigin(settings.embeddingBaseUrl);
  return origin !== null && origin === serviceOrigin(settings.baseUrl);
}

export function isLocalEmbeddingAddress(address?: string) {
  const origin = serviceOrigin(address);
  return origin !== null && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname);
}

export function embeddingKey(settings: AiSettings) {
  if (settings.embeddingPreset === 'local-gguf') return 'local-gguf';
  const explicit = settings.embeddingApiKey?.trim();
  if (explicit) return explicit;
  if (settings.embeddingPreset === 'ollama') return 'ollama';
  return sharesChatOrigin(settings) ? settings.apiKey.trim() : '';
}
