import { translate, type Message } from '../../lib/i18n';
import type { PluginRegistryEntry } from '../../core/plugins/pluginRegistry';
import { isFeaturePluginManifest } from '../../core/plugins/sourceProtocol';
import type { PluginSignatureSpec } from '../../lib/native/pluginHost';
import { PluginGlyph } from '../common/PluginGlyph';
import { BookOpen, Layers, Play } from '../icons/IconfontIcons';

export const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;

export type MarketplaceTab = 'market' | 'sources';
export type MarketplaceCategory = 'all' | 'installed' | 'feature' | 'book' | 'media';

export interface MarketplaceSourceEntry {
  entry: PluginRegistryEntry;
  sourceUrl: string;
  sourceName: string;
  isDevWorkspace: boolean;
  signature?: PluginSignatureSpec;
  alternateDownloadUrls?: string[];
}

export type LocalizedCopy = Readonly<{
  'zh-CN': string;
  'zh-TW': string;
  en: string;
  ja: string;
}>;

export function pickText(locale: string, copy: LocalizedCopy): string {
  if (locale === 'zh-CN' || locale.startsWith('zh-Hans')) return copy['zh-CN'];
  if (locale === 'zh-TW' || locale === 'zh-HK' || locale.startsWith('zh-Hant')) return copy['zh-TW'];
  if (locale === 'ja' || locale.startsWith('ja-')) return copy.ja;
  return copy.en;
}

const CAPABILITY_LABELS: Record<string, Message> = {
  'book-search': '书源搜索',
  'book-download': '书籍下载',
  'media-resolve': '媒体解析',
  'media-collection': '合集订阅',
  'media-subtitles': '字幕',
  'dictionary-lookup': '划词词典',
  'export-target': '笔记导出',
  'notes-center': '笔记中心',
  'reader-drawer': '阅读抽屉',
  'agent-tools': 'AI 笔记工具',
  'ai-assistant': 'AI 对话',
  'rag-knowledge': '知识库',
};

const LOCALIZED_CAPABILITY_LABELS: Record<string, LocalizedCopy> = {
  'declarative-ui': {
    'zh-CN': '声明式界面',
    'zh-TW': '宣告式介面',
    en: 'Declarative UI',
    ja: '宣言的 UI',
  },
  'knowledge-source': {
    'zh-CN': '知识源',
    'zh-TW': '知識來源',
    en: 'Knowledge Source',
    ja: 'ナレッジソース',
  },
};

export function formatCapabilityLabel(cap: string, locale: string): string {
  const key = CAPABILITY_LABELS[cap];
  if (key) return translate(key);
  const localized = LOCALIZED_CAPABILITY_LABELS[cap];
  return localized ? pickText(locale, localized) : cap;
}

export function formatAuthTypeLabel(type: string): string {
  if (type === 'form') return translate('账号密码登录');
  if (type === 'webview-cookies') return translate('网页登录');
  return translate('无需登录');
}

export function formatPluginInstallError(err: unknown): string {
  const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
  if (code === 'app_version_too_old') return translate('该插件需要更新版 Plip 才能安装。');
  if (code === 'unsupported_platform') return translate('该插件不支持当前平台。');
  if (code === 'sha256_mismatch') return translate('插件包 SHA-256 校验未通过，文件可能已损坏或被篡改。');
  if (code === 'invalid_signature') return translate('插件签名验证失败，安装包可能已被篡改。');
  if (code === 'feature_signature_required') {
    return translate('该阅读增强插件缺少官方或受信任发布者签名，无法从远程安装；请更新 Plip 应用或使用已签名的官方插件源。');
  }
  if (code === 'untrusted_feature_publisher') {
    return translate('该阅读增强插件的签名发布者未受信任，已拒绝安装。');
  }
  if (code === 'untrusted_feature_plugin') {
    return translate('无法验证该阅读增强插件的信任来源，请更新 Plip 应用后重试。');
  }
  if (code === 'publisher_mismatch') {
    return translate('插件更新包的发布者与已安装版本不一致，已拒绝覆盖安装。');
  }
  if (code === 'plugin_integrity_mismatch' || code === 'staged_plugin_mismatch') {
    return translate('插件完整性校验未通过，请刷新后重试。');
  }
  if (code === 'plugin_forbidden_syntax') return translate('插件脚本包含被沙箱禁止的语法（如动态 import），已拒绝安装。');
  if (code === 'invalid_url') return translate('插件链接必须是公开 HTTPS 地址。');
  if (code === 'download_failed' || code === 'not_found') return translate('下载插件包失败，请检查链接或稍后重试。');
  if (code === 'network') return translate('网络连接失败，请检查网络后重试。');
  if (code === 'timeout') return translate('下载或校验超时，请重试。');
  if (code === 'invalid_plugin_archive_size' || code === 'plugin_archive_too_large') {
    return translate('插件包体积超出限制。');
  }
  if (
    code === 'invalid_plugin_archive'
    || code === 'invalid_plugin_archive_entries'
    || code === 'invalid_plugin_path'
    || code === 'duplicate_plugin_path'
  ) {
    return translate('插件包格式无效或已损坏。');
  }
  if (
    code === 'missing_plugin_manifest'
    || code === 'invalid_plugin_manifest'
    || code === 'missing_plugin_entry'
    || code === 'invalid_plugin_entry'
    || code === 'missing_plugin_icon'
    || code === 'invalid_plugin_icon'
  ) {
    return translate('插件清单或入口脚本无效。');
  }
  return code
    ? translate('插件安装失败：{code}', { code })
    : translate('插件安装失败，请检查插件包格式。');
}

export function formatPluginSourceError(err: unknown): string {
  const code = typeof err === 'string' ? err : err instanceof Error ? err.message : 'network';
  if (code === 'network') return translate('网络连接失败，请检查网络后重试。');
  if (code === 'timeout') return translate('下载或校验超时，请重试。');
  if (code === 'invalid_url') return translate('插件源链接必须是公开 HTTPS 地址。');
  return translate('读取插件源失败：{code}', { code: code || 'network' });
}

export function entryMatchesCategory(
  entry: Pick<PluginRegistryEntry, 'capabilities' | 'kind'>,
  category: Exclude<MarketplaceCategory, 'installed'>,
): boolean {
  if (category === 'all') return true;
  if (category === 'feature') {
    return isFeaturePluginManifest(entry);
  }
  if (category === 'book') {
    return entry.capabilities.includes('book-search') || entry.capabilities.includes('book-download');
  }
  return (
    entry.capabilities.includes('media-resolve')
    || entry.capabilities.includes('media-collection')
    || entry.capabilities.includes('media-subtitles')
  );
}

export function ExternalPluginLogo({
  iconDataUrl,
  capabilities,
}: {
  iconDataUrl?: string;
  capabilities: ReadonlyArray<string>;
  variant?: 'card' | 'inline';
}) {
  const isBook = capabilities.includes('book-search') || capabilities.includes('book-download');
  const isMedia = capabilities.includes('media-resolve') || capabilities.includes('media-collection');
  const EntryIcon = isBook ? BookOpen : isMedia ? Play : Layers;
  const tone = isBook ? 'blue' : isMedia ? 'rose' : 'violet';

  return (
    <span className="plip-set-app-ico" data-tone={tone} aria-hidden="true">
      <PluginGlyph iconDataUrl={iconDataUrl} fallback={EntryIcon} className="size-full" />
    </span>
  );
}

export function devPackageFileName(entry: PluginRegistryEntry): string {
  try {
    const pathname = new URL(entry.downloadUrl).pathname;
    const raw = pathname.split('/').pop() ?? '';
    const decoded = decodeURIComponent(raw);
    if (decoded.endsWith('.plipx') && !decoded.includes('/') && !decoded.includes('\\')) {
      return decoded;
    }
  } catch {
    // fall back to canonical `<id>-<version>.plipx`
  }
  return `${entry.id}-${entry.version}.plipx`;
}
