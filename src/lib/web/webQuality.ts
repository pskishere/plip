import type { BookBlock } from '../../types/book';
import type { WebQualityReport } from './webTypes';

/**
 * Domains whose articles are predominantly client-rendered SPAs, heavy hydration
 * shells, or require WebView execution for complete content/images.
 */
const SPA_HEAVY_HOST_SUFFIXES = [
  'x.com',
  'twitter.com',
  'notion.site',
  'notion.so',
  'feishu.cn',
  'larksuite.com',
  'yuque.com',
  'xiaohongshu.com',
  'reddit.com',
  'threads.net',
  'bsky.app',
  'bilibili.com',
  'zhihu.com',
  'juejin.cn',
  'toutiao.com',
  'mp.weixin.qq.com',
];

/** Domains that often serve intrusive "Open in App" gates to mobile User-Agents. */
const PREFER_DESKTOP_UA_SUFFIXES = [
  'zhihu.com',
  'xiaohongshu.com',
  'reddit.com',
  'weibo.com',
  'tieba.baidu.com',
  'csdn.net',
  'juejin.cn',
  'douban.com',
];

export function matchHostSuffix(hostname: string, suffixes: readonly string[]): boolean {
  const host = hostname.replace(/^www\./i, '').toLowerCase();
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

export function isSpaHeavyUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return matchHostSuffix(parsed.hostname, SPA_HEAVY_HOST_SUFFIXES);
  } catch {
    return false;
  }
}

export function shouldPreferDesktopUa(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return matchHostSuffix(parsed.hostname, PREFER_DESKTOP_UA_SUFFIXES);
  } catch {
    return false;
  }
}

export function blockPlainText(block: BookBlock): string {
  switch (block.type) {
    case 'image':
    case 'video':
    case 'divider':
      return '';
    case 'table':
      return [...block.headers, ...block.rows.flatMap((row) => row)].join(' ');
    default:
      return block.text;
  }
}

export function countBlockChars(blocks: readonly BookBlock[]): number {
  let total = 0;
  for (const block of blocks) {
    total += blockPlainText(block).length;
  }
  return total;
}

/** Characters inside substantive sentences/blocks (filters short nav/byline scraps). */
export function articleScore(blocks: readonly BookBlock[]): number {
  let substantive = 0;
  for (const block of blocks) {
    if (block.type === 'table') {
      const cells = block.headers.length + block.rows.reduce((sum, r) => sum + r.length, 0);
      if (cells >= 4) substantive += Math.min(400, blockPlainText(block).length);
      continue;
    }
    if (block.type === 'code') {
      if (block.text.length >= 24) substantive += Math.min(600, block.text.length);
      continue;
    }
    const text = blockPlainText(block);
    if (text.length >= 36) substantive += text.length;
  }
  return substantive;
}

export function detectBlockedOrInterstitialHtml(html: string): {
  blocked: boolean;
  reason?: 'captcha' | 'js_required' | 'login_wall' | 'spa_shell';
} {
  if (!html) return { blocked: true, reason: 'spa_shell' };
  const sample = html.slice(0, 16000).toLowerCase();
  const strippedLen = html
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim().length;

  const isCaptcha =
    sample.includes("verify that you're not a robot") ||
    sample.includes('verify you are human') ||
    sample.includes('checking if the site connection is secure') ||
    sample.includes('cf-turnstile') ||
    sample.includes('g-recaptcha') ||
    sample.includes('h-captcha') ||
    sample.includes('安全验证') ||
    sample.includes('环境异常') ||
    (sample.includes('<title>just a moment') && sample.includes('cloudflare'));
  if (isCaptcha && strippedLen < 1600) {
    return { blocked: true, reason: 'captcha' };
  }

  const isJsGate =
    sample.includes('javascript is disabled') ||
    sample.includes('enable javascript and cookies to continue') ||
    sample.includes('please enable js and disable any ad blocker') ||
    sample.includes('you need to enable javascript to run this app') ||
    sample.includes('please enable javascript to view');
  if (isJsGate && strippedLen < 1400) {
    return { blocked: true, reason: 'js_required' };
  }

  const isLoginWall =
    (sample.includes('sign in to continue') ||
      sample.includes('log in to continue') ||
      sample.includes('登录后即可查看') ||
      sample.includes('请先登录')) &&
    strippedLen < 900;
  if (isLoginWall) {
    return { blocked: true, reason: 'login_wall' };
  }

  const looksLikeSpaShell =
    strippedLen < 350 &&
    (/<div[^>]+id=["'](?:root|app|__next|__nuxt|mount)["'][^>]*>/i.test(html) ||
      sample.includes('__next_data__') ||
      sample.includes('window.__initial_state__'));
  if (looksLikeSpaShell) {
    return { blocked: true, reason: 'spa_shell' };
  }

  return { blocked: false };
}

export function isBlockedOrInterstitialHtml(html: string): boolean {
  return detectBlockedOrInterstitialHtml(html).blocked;
}

/**
 * Multi-dimensional quality gate deciding whether static HTTP extraction is
 * already crisp enough (~200ms) or should escalate to the native WebView.
 */
export function evaluateExtractionQuality(
  html: string,
  blocks: readonly BookBlock[],
  url: string,
): WebQualityReport {
  const totalChars = countBlockChars(blocks);
  const substantiveChars = articleScore(blocks);
  const paragraphCount = blocks.filter(
    (b) => b.type === 'paragraph' || b.type === 'quote' || b.type === 'list-item' || b.type === 'code' || b.type === 'table',
  ).length;
  const imageCount = blocks.filter((b) => b.type === 'image').length;

  const gate = detectBlockedOrInterstitialHtml(html);
  const reasons: string[] = [];

  if (gate.blocked) {
    reasons.push(`gate:${gate.reason}`);
  }
  if (substantiveChars < 280 && imageCount < 2) {
    reasons.push('thin_substantive_prose');
  }
  if (paragraphCount < 2 && totalChars < 450 && imageCount < 2) {
    reasons.push('few_paragraphs');
  }

  // Detect pages where static HTML contains unhydrated lazy images with empty/placeholder src.
  const lazyAttrMatches = html.match(/\b(?:data-src|data-actualsrc|data-original|data-lazy-src)\s*=/gi)?.length ?? 0;
  if (lazyAttrMatches >= 4 && imageCount === 0 && totalChars < 2500) {
    reasons.push('unhydrated_lazy_media');
  }

  // Detect teaser / paywall truncation signals on short extracted bodies.
  const trailingText = blocks
    .slice(-3)
    .map((b) => blockPlainText(b))
    .join(' ')
    .toLowerCase();
  if (
    totalChars < 900 &&
    /(阅读全文|展开全文|继续阅读|打开\s*app\s*阅读|continue reading|read the full|subscribe to read)/i.test(trailingText)
  ) {
    reasons.push('truncated_teaser');
  }

  // Known SPA domains with low prose should escalate even if they rendered a meta description.
  if (isSpaHeavyUrl(url) && substantiveChars < 500 && imageCount < 3) {
    reasons.push('spa_heavy_domain');
  }

  return {
    substantiveChars,
    totalChars,
    paragraphCount,
    imageCount,
    blocked: gate.blocked,
    blockedReason: gate.reason,
    needsWebView: reasons.length > 0,
    reasons,
  };
}
