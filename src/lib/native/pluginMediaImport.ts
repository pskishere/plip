import { translate, type Message } from '../i18n';
import {
  resolvePluginMediaUrl,
  type PluginMediaImportOutcome,
} from '../../core/plugins/mediaBookBuilder';
import { normalizeSourceError, type SourceErrorCode } from '../../core/plugins/sourceProtocol';
import { fetchPluginAsset, getNativePluginRuntime } from './pluginHost';

const MEDIA_PLUGIN_ERRORS: Record<SourceErrorCode, Message> = {
  network: '媒体源连接失败，请检查网络后重试。',
  timeout: '媒体源响应超时，请重试。',
  rate_limited: '媒体源请求过于频繁，请稍后再试。',
  auth_required: '该媒体源需要登录后才能导入。',
  quota: '今天的媒体源额度已用完，请稍后再试。',
  unavailable: '媒体源暂时无法访问，请稍后重试。',
  invalid_response: '插件无法解析该媒体链接，请检查链接格式。',
  file_unavailable: '该媒体内容当前不可用。',
};

function formatMediaPluginError(error: unknown): string {
  const raw = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  if (raw === 'plugin_tripped') {
    return translate('该插件多次超时或异常已自动暂停，可点击下方重置后再试。');
  }
  return translate(MEDIA_PLUGIN_ERRORS[normalizeSourceError(error)]);
}

/**
 * Attempt to import a pasted URL through any installed `.plipx` media plugin.
 * Dynamically imported only in non-App-Store native builds so App Store bundles stay clean.
 */
export async function tryImportPluginMediaUrl(
  rawUrl: string,
  options?: { onStatus?: (status: string) => void },
): Promise<PluginMediaImportOutcome> {
  try {
    return await resolvePluginMediaUrl({
      rawUrl,
      runtime: getNativePluginRuntime(),
      fetchAsset: fetchPluginAsset,
      labels: {
        videoSectionTitle: translate('视频'),
        emptyTranscriptPlaceholder: translate('该视频暂无字幕文本，可直接播放。'),
        resolvingStatus: translate('正在通过插件解析媒体…'),
        captionsStatus: translate('正在抓取字幕…'),
      },
      onStatus: options?.onStatus,
    });
  } catch (error) {
    throw new Error(formatMediaPluginError(error));
  }
}
