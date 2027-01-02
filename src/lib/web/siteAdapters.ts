import { matchHostSuffix } from './webQuality';
import type { SiteAdapterExtraction, SiteExtractionRule } from './webTypes';

function cleanText(raw: string | null | undefined): string {
  return (raw || '').replace(/\s+/g, ' ').trim();
}

function firstText(doc: Document, selectors?: string[]): string {
  if (!selectors) return '';
  for (const selector of selectors) {
    try {
      const el = doc.querySelector(selector);
      const raw = el?.tagName.toLowerCase() === 'meta'
        ? el.getAttribute('content')
        : el?.textContent;
      const txt = cleanText(raw);
      if (txt) return txt;
    } catch {
      // ignore invalid selector
    }
  }
  return '';
}

function firstElement(doc: Document, selectors: string[]): Element | null {
  for (const selector of selectors) {
    try {
      const el = doc.querySelector(selector);
      if (el && cleanText(el.textContent).length >= 30) {
        return el;
      }
    } catch {
      // ignore invalid selector
    }
  }
  return null;
}

/**
 * Built-in site adapters for high-frequency Chinese & technical web platforms
 * that Defuddle does not cover natively or that ship unusual DOM structures.
 */
const BUILTIN_SITE_RULES: SiteExtractionRule[] = [
  {
    id: 'x-article',
    name: 'X (Twitter)',
    hosts: ['x.com', 'twitter.com'],
    matchDocument(doc) {
      return Boolean(doc.querySelector('.x-article-body'));
    },
    contentSelectors: ['article .x-article-body', '.x-article-body'],
    titleSelectors: [
      'article h1.font-article',
      'h1.font-article',
      '[data-testid="twitter-article-title"]',
      'article h1',
    ],
    authorSelectors: ['meta[name="twitter:creator"]'],
    dateSelectors: ['meta[property="article:published_time"]'],
    removeSelectors: ['button', '[data-slot="xds-menu-trigger"]'],
    prepareDocument(doc) {
      const body = doc.querySelector('article .x-article-body, .x-article-body');
      if (!body) return;
      const upgradeTwitterMediaUrl = (raw: string): string => {
        if (!/pbs\.twimg\.com\/media\//i.test(raw)) return raw;
        if (/[?&]name=\w+/i.test(raw)) {
          return raw.replace(/([?&])name=\w+/i, '$1name=large');
        }
        return `${raw}${raw.includes('?') ? '&' : '?'}name=large`;
      };
      Array.from(body.querySelectorAll('img')).forEach((img) => {
        const src = (img.getAttribute('src') || '').trim();
        if (src) img.setAttribute('src', upgradeTwitterMediaUrl(src));
      });
      // Redesigned X articles may separate paragraphs inside a single `<p>` with `<br><br>`.
      // Split double `<br>` into distinct `<p>` blocks and turn single `<br>` into spacing so
      // adjacent `<span>` children never concatenate without a separator.
      Array.from(body.querySelectorAll('p')).forEach((p) => {
        if (!p.querySelector('br')) return;
        const segments: Node[][] = [[]];
        let brRun = 0;
        const flushBreaks = () => {
          if (brRun >= 2) {
            if (segments[segments.length - 1]!.length > 0) {
              segments.push([]);
            }
          } else if (brRun === 1) {
            segments[segments.length - 1]!.push(doc.createTextNode(' '));
          }
          brRun = 0;
        };
        for (const child of Array.from(p.childNodes)) {
          if (child.nodeType === 1 && (child as Element).tagName.toLowerCase() === 'br') {
            brRun += 1;
            continue;
          }
          if (child.nodeType === 3 && !(child.nodeValue || '').trim() && brRun > 0) {
            continue;
          }
          flushBreaks();
          segments[segments.length - 1]!.push(child);
        }
        const nonEmpty = segments.filter((nodes) =>
          nodes.some(
            (n) =>
              (n.textContent || '').trim().length > 0 ||
              (n.nodeType === 1 && Boolean((n as Element).querySelector('img, video'))),
          ),
        );
        if (nonEmpty.length === 0) return;
        const frag = doc.createDocumentFragment();
        for (const nodes of nonEmpty) {
          const nextP = doc.createElement('p');
          for (const node of nodes) nextP.appendChild(node);
          frag.appendChild(nextP);
        }
        if (p.parentNode) {
          p.parentNode.insertBefore(frag, p);
          p.parentNode.removeChild(p);
        }
      });
      // Fall back to the article cover image inside `<article>` when `og:image` is absent.
      if (!doc.querySelector('meta[property="og:image"], meta[name="twitter:image"]')) {
        const coverImg = doc.querySelector('article a[href*="/article/"][href*="/media/"] img');
        const coverSrc = coverImg?.getAttribute('src')?.trim();
        if (coverSrc && doc.head) {
          const meta = doc.createElement('meta');
          meta.setAttribute('property', 'og:image');
          meta.setAttribute('content', upgradeTwitterMediaUrl(coverSrc));
          doc.head.appendChild(meta);
        }
      }
      // Enrich `@handle` with display name from `<article>` header when present.
      const creatorMeta = doc.querySelector('meta[name="twitter:creator"]');
      const handleClean = (creatorMeta?.getAttribute('content') || '').trim().replace(/^@/, '');
      if (creatorMeta && handleClean) {
        const articleEl = body.closest('article');
        if (articleEl) {
          const lowerHandle = handleClean.toLowerCase();
          const profileLinks = Array.from(articleEl.querySelectorAll('a[href]')).filter((a) => {
            const href = (a.getAttribute('href') || '').trim().toLowerCase();
            return href === `/${lowerHandle}` || href.endsWith(`/${lowerHandle}`);
          });
          const displayName = profileLinks
            .map((a) => cleanText(a.textContent))
            .find((txt) => txt && !txt.startsWith('@') && txt.toLowerCase() !== lowerHandle);
          if (displayName) {
            creatorMeta.setAttribute('content', `${displayName} (@${handleClean})`);
          }
        }
      }
    },
  },
  {
    id: 'wechat',
    name: '微信公众号',
    hosts: ['mp.weixin.qq.com'],
    contentSelectors: ['#js_content', '.rich_media_content'],
    titleSelectors: ['#activity-name', '.rich_media_title'],
    authorSelectors: ['#js_name', '.rich_media_meta_nickname', '#meta_content .rich_media_meta_text'],
    dateSelectors: ['#publish_time'],
    removeSelectors: [
      '.qr_code_pc',
      '.rich_media_tool',
      '#js_pc_qr_code',
      '#js_tags',
      '.code-snippet__line-index',
      '.reward_area',
      '.original_area_primary',
      '.js_underline_content_tooltip',
    ],
    prepareDocument(doc) {
      // WeChat ships #js_content with inline visibility:hidden; opacity:0 before its own JS runs.
      const content = doc.querySelector('#js_content, .rich_media_content');
      if (content) {
        content.removeAttribute('style');
        content.removeAttribute('data-plip-hidden');
      }
      // Hydrate WeChat data-src images & normalize code snippet blocks.
      doc.querySelectorAll('img[data-src]').forEach((img) => {
        const dataSrc = img.getAttribute('data-src');
        const src = img.getAttribute('src') || '';
        if (dataSrc && (!src || src.startsWith('data:'))) {
          img.setAttribute('src', dataSrc);
        }
      });
      doc.querySelectorAll('.code-snippet__fix').forEach((wrap) => {
        const lines = Array.from(wrap.querySelectorAll('code'))
          .map((code) => code.textContent || '')
          .join('\n')
          .trim();
        if (lines) {
          const pre = doc.createElement('pre');
          const code = doc.createElement('code');
          const lang = wrap.getAttribute('data-lang') || '';
          if (lang) code.setAttribute('data-lang', lang);
          code.textContent = lines;
          pre.appendChild(code);
          wrap.replaceWith(pre);
        }
      });
    },
  },
  {
    id: 'zhihu',
    name: '知乎',
    hosts: ['zhihu.com', 'zhuanlan.zhihu.com'],
    contentSelectors: [
      'article .Post-RichTextContainer .RichText',
      '.Post-RichText',
      '.QuestionAnswer-content .RichContent-inner',
      '.AnswerItem .RichContent-inner',
    ],
    titleSelectors: ['.Post-Title', '.QuestionHeader-title', 'h1'],
    authorSelectors: ['.AuthorInfo-name .UserLink-link', '.AuthorInfo-name', 'meta[name="author"]'],
    dateSelectors: ['.ContentItem-time'],
    removeSelectors: [
      '.Modal-wrapper',
      '.SignFlowModal',
      '.RichContent-actions',
      '.ContentItem-actions',
      '.Post-topicsAndReviewer',
      '.Recommendations-Main',
      '.Comments-container',
      '.OpenInAppButton',
    ],
    preferDesktopUa: true,
    prepareDocument(doc) {
      doc.querySelectorAll('img[data-actualsrc], img[data-original]').forEach((img) => {
        const actual = img.getAttribute('data-original') || img.getAttribute('data-actualsrc');
        if (actual) img.setAttribute('src', actual);
      });
      // Zhihu encodes LaTeX formulas on <span class="ztext-math" data-tex="...">
      doc.querySelectorAll('.ztext-math[data-tex], [data-formula]').forEach((el) => {
        const tex = (el.getAttribute('data-tex') || el.getAttribute('data-formula') || '').trim();
        if (tex) {
          const math = doc.createElement('math');
          math.setAttribute('data-latex', tex);
          math.textContent = tex;
          el.replaceWith(math);
        }
      });
    },
  },
  {
    id: 'juejin',
    name: '掘金',
    hosts: ['juejin.cn'],
    contentSelectors: ['#article-root .markdown-body', '.article-viewer .markdown-body', '.markdown-body'],
    titleSelectors: ['.article-title', 'h1'],
    authorSelectors: ['.author-name .name', '.username .name'],
    dateSelectors: ['time.time'],
    removeSelectors: [
      '.code-block-extension-header',
      '.copy-code-btn',
      '.article-suspended-panel',
      '.recommended-area',
      '.comment-box',
    ],
    preferDesktopUa: true,
  },
  {
    id: 'sspai',
    name: '少数派',
    hosts: ['sspai.com'],
    contentSelectors: ['.article-body .content', '.article__main__content', 'article .content'],
    titleSelectors: ['#article-title', '.title', 'h1'],
    authorSelectors: ['.author-info .nickname', '.author-name'],
    removeSelectors: ['.article-actionBar', '.comment-wrapper', '.related-articles'],
  },
  {
    id: 'yuque',
    name: '语雀',
    hosts: ['yuque.com'],
    contentSelectors: ['.ne-viewer-body', '#content .lake-content', '.lake-content-reader'],
    titleSelectors: ['#article-title', 'h1.doc-title', 'h1'],
    authorSelectors: ['.user-name', '.author-name'],
    preferWebView: true,
    removeSelectors: ['.ne-codeblock-header', '.ne-copy-btn'],
  },
  {
    id: 'feishu',
    name: '飞书文档',
    hosts: ['feishu.cn', 'larksuite.com'],
    contentSelectors: ['.page-block-children', '.docx-page-block', '[data-page-id]', 'main'],
    titleSelectors: ['.page-block-header', '.doc-title', 'h1'],
    preferWebView: true,
    removeSelectors: ['.suite-comment-panel', '.catalogue-container', '.toolbar-wrapper'],
  },
  {
    id: 'notion',
    name: 'Notion',
    hosts: ['notion.site', 'notion.so'],
    contentSelectors: ['.notion-page-content', 'main.notion-frame', 'article'],
    titleSelectors: ['.notion-page-block h1', '.notion-title', 'h1'],
    preferWebView: true,
    removeSelectors: ['.notion-topbar', '.notion-sidebar-container', '.notion-help-button'],
  },
  {
    id: 'csdn',
    name: 'CSDN',
    hosts: ['blog.csdn.net', 'csdn.net'],
    contentSelectors: ['#article_content', '#content_views', '.markdown_views'],
    titleSelectors: ['#articleContentId', '.title-article', 'h1'],
    authorSelectors: ['.follow-nickName', '.user-name'],
    preferDesktopUa: true,
    removeSelectors: [
      '.pre-numbering',
      '.hljs-button',
      '.hide-article-box',
      '.recommend-box',
      '.comment-box',
      '.template-box',
    ],
  },
  {
    id: 'cnblogs',
    name: '博客园',
    hosts: ['cnblogs.com'],
    contentSelectors: ['#cnblogs_post_body', '.postBody'],
    titleSelectors: ['#cb_post_title_url', '.postTitle', 'h1'],
    authorSelectors: ['#Header1_HeaderTitle', '.author'],
    removeSelectors: ['#blog_post_info_block', '.postDesc', '.cnblogs_code_toolbar'],
  },
  {
    id: 'douban',
    name: '豆瓣',
    hosts: ['douban.com'],
    contentSelectors: ['#link-report .note', '.review-content', '#link-report .topic-richtext'],
    titleSelectors: ['.note-header h1', '.article h1', 'h1'],
    authorSelectors: ['.note-author', '.main-hd a'],
    preferDesktopUa: true,
    removeSelectors: ['.note-ft', '.review-panel', '.comments-section'],
  },
  {
    id: 'ar5iv',
    name: 'ar5iv / arXiv HTML',
    hosts: ['ar5iv.labs.arxiv.org', 'arxiv.org'],
    pathPattern: /^\/html\//i,
    contentSelectors: ['article.ltx_document', '.ltx_page_main', 'main'],
    titleSelectors: ['h1.ltx_title_document', 'h1'],
    authorSelectors: ['.ltx_authors .ltx_personname'],
    removeSelectors: ['.ltx_page_navbar', '.ar5iv-footer', 'nav'],
  },
];

const customSiteRules: SiteExtractionRule[] = [];

/** Register an extra declarative site extraction rule at runtime (e.g. user/plugin rule packs). */
export function registerSiteExtractionRule(rule: SiteExtractionRule): void {
  const existingIdx = customSiteRules.findIndex((r) => r.id === rule.id);
  if (existingIdx >= 0) {
    customSiteRules[existingIdx] = rule;
  } else {
    customSiteRules.push(rule);
  }
}

export function findMatchingSiteRule(rawUrl: string): SiteExtractionRule | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  const allRules = [...customSiteRules, ...BUILTIN_SITE_RULES];
  for (const rule of allRules) {
    if (!matchHostSuffix(parsed.hostname, rule.hosts)) continue;
    if (rule.pathPattern && !rule.pathPattern.test(parsed.pathname)) continue;
    return rule;
  }
  return null;
}

/**
 * Apply matching site adapter preprocessing and return structured hints +
 * optional narrowed content root (on a cloned element safe to mutate).
 */
export function applySiteAdapter(doc: Document, url: string): SiteAdapterExtraction | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const allRules = [...customSiteRules, ...BUILTIN_SITE_RULES];
  let rule: SiteExtractionRule | null = null;
  for (const candidate of allRules) {
    if (!matchHostSuffix(parsed.hostname, candidate.hosts)) continue;
    if (candidate.pathPattern && !candidate.pathPattern.test(parsed.pathname)) continue;
    if (candidate.matchDocument && !candidate.matchDocument(doc, url)) continue;
    rule = candidate;
    break;
  }
  if (!rule) return null;

  if (rule.prepareDocument) {
    try {
      rule.prepareDocument(doc, url);
    } catch {
      // Ignore adapter prep errors so generic extraction still proceeds.
    }
  }

  const title = firstText(doc, rule.titleSelectors);
  const author = firstText(doc, rule.authorSelectors);
  const publishedAt = firstText(doc, rule.dateSelectors) || undefined;
  const rawRoot = firstElement(doc, rule.contentSelectors);
  let contentRoot: Element | undefined;
  if (rawRoot) {
    const cloned = rawRoot.cloneNode(true) as Element;
    if (rule.removeSelectors && rule.removeSelectors.length > 0) {
      try {
        cloned.querySelectorAll(rule.removeSelectors.join(',')).forEach((el) => el.remove());
      } catch {
        // ignore invalid selector
      }
    }
    contentRoot = cloned;
  }

  return {
    ruleId: rule.id,
    title: title || undefined,
    author: author || undefined,
    siteName: rule.name,
    publishedAt,
    contentRoot,
  };
}
