import type { ApiChatProvider, ModelEndpoint } from '../../types/book';
import { translate } from '../i18n';
import { chatFetch, magpieBaseUrl } from './magpie';
import { serviceOrigin } from './modelSettings';
import { chatProviderPresets, officialChatBase, providerFetch, providerModelsUrl } from './chatProviders';

export async function listChatModels(
  endpoint: ModelEndpoint,
  signal: AbortSignal,
  provider?: ApiChatProvider,
): Promise<string[]> {
  const { baseUrl, apiKey } = endpoint;
  if (!serviceOrigin(baseUrl) || (provider && !officialChatBase(provider, baseUrl))) {
    throw new Error(translate('请输入完整的 HTTP 或 HTTPS 接口地址。'));
  }
  const loopback = magpieBaseUrl(baseUrl);
  const url = new URL(loopback ?? baseUrl.trim());
  url.pathname = `${url.pathname.replace(/\/+$/, '')}/models`;
  url.hash = '';

  let response;
  try {
    const fetchModels = provider ? providerFetch(provider, endpoint) : chatFetch(apiKey, Boolean(loopback));
    response = await fetchModels(provider ? providerModelsUrl(provider, baseUrl) : url.href, { signal, cache: 'no-store', redirect: 'error' });
  } catch {
    signal.throwIfAborted();
    throw new Error(translate(loopback
      ? '连接不到 Magpie。请确认本机网关已启动，地址和端口正确。'
      : '无法连接模型接口，请检查地址与网络。'));
  }
  if (response.status === 401 || response.status === 403) {
    throw new Error(translate(loopback
      ? 'Magpie 拒绝了访问，请检查网关密钥。'
      : '接口拒绝访问，请检查 API Key。'));
  }
  if (!response.ok) {
    if (provider && [404, 405, 501].includes(response.status)) {
      return [...chatProviderPresets[provider].models];
    }
    throw new Error(translate(loopback ? '获取 Magpie 模型失败（HTTP {status}）。' : '获取模型失败（HTTP {status}）。', { status: response.status }));
  }

  const payload: { data?: { id?: unknown; capabilities?: { completion_chat?: boolean } }[] } | null = await response.json().catch(() => null);
  const models = new Set<string>();
  if (Array.isArray(payload?.data)) {
    for (const entry of payload.data) {
      if (typeof entry?.id === 'string' && entry.id.trim() && entry.capabilities?.completion_chat !== false) models.add(entry.id.trim());
    }
  }
  if (!models.size) throw new Error(translate('接口没有返回可用模型。'));
  return [...models];
}
