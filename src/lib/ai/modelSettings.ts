import type { AiSettings, EmbeddingProviderPreset, ModelEndpoint } from '../../types/book';

export function setEmbeddingEnabled(settings: AiSettings, enabled: boolean): AiSettings {
  if (!enabled) return { ...settings, embeddingEnabled: false };

  const { embeddingPreset } = settings;
  if (embeddingPreset && embeddingPreset !== 'none') {
    return { ...settings, embeddingEnabled: true };
  }

  // Older versions moved the most recently used endpoint out of the active fields when turning search off.
  const saved = settings.savedEmbeddingProviders ?? {};
  const lastPreset = (Object.keys(saved) as Exclude<EmbeddingProviderPreset, 'none'>[]).at(-1);
  const lastEndpoint = lastPreset && saved[lastPreset];
  if (!settings.embeddingBaseUrl && lastPreset && lastEndpoint) {
    return {
      ...settings,
      embeddingEnabled: true,
      embeddingPreset: lastPreset,
      embeddingBaseUrl: lastEndpoint.baseUrl,
      embeddingModel: lastEndpoint.model,
      embeddingApiKey: lastEndpoint.apiKey,
    };
  }

  return { ...settings, embeddingEnabled: true, embeddingPreset: 'custom' };
}

export function serviceOrigin(address?: string) {
  if (!address || !/^https?:\/\//i.test(address.trim())) return null;
  try {
    const url = new URL(address);
    return url.username || url.password ? null : url.origin;
  } catch {
    return null;
  }
}

export function missingChatField(settings: ModelEndpoint): 'baseUrl' | 'model' | null {
  if (!serviceOrigin(settings.baseUrl)) return 'baseUrl';
  if (!settings.model.trim()) return 'model';
  return null;
}

export function sharesChatOrigin(settings: AiSettings) {
  const origin = serviceOrigin(settings.embeddingBaseUrl);
  return origin !== null && origin === serviceOrigin(settings.baseUrl);
}

export function isLocalEmbeddingAddress(address?: string) {
  const origin = serviceOrigin(address);
  return origin !== null && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname);
}

export function embeddingKey(settings: AiSettings) {
  const explicit = settings.embeddingApiKey?.trim();
  if (explicit) return explicit;
  if (settings.embeddingPreset === 'ollama') return 'ollama';
  return sharesChatOrigin(settings) ? settings.apiKey.trim() : '';
}
