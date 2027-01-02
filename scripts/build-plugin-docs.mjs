#!/usr/bin/env node
/**
 * Build static, zero-dependency HTML documentation pages for Plip plugin developers
 * from `docs/plugin-development/*.md`, aligned with the official Plip V3 website style.
 *
 * Output structure under `<outDir>/docs/`:
 *   - `index.html`                       -> `/plugins/docs/` (Overview & Quickstart, zh/en)
 *   - `manifest-and-security/index.html` -> `/plugins/docs/manifest-and-security/`
 *   - `source-plugins/index.html`        -> `/plugins/docs/source-plugins/`
 *   - `testing-and-publishing/index.html`-> `/plugins/docs/testing-and-publishing/`
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  SITE_LANGUAGE_COOKIE,
  SITE_LOCALES,
  siteCopy,
} from '../server/plip-site-i18n.mjs';
import {
  COMMUNITY_PLUGINS_REPOSITORY_URL,
  OFFICIAL_X_HANDLE,
  OFFICIAL_X_URL,
  REPOSITORY_URL,
} from '../server/plip-seo.mjs';

const DEFAULT_DOCS_SOURCE_DIR = resolve('docs/plugin-development');
const OFFICIAL_SITE_CSS = readFileSync(new URL('../server/plip-site.css', import.meta.url), 'utf8').trim();
const DEFAULT_LOCALE = 'zh-CN';

const DOC_PAGES = [
  {
    slug: '',
    sourceFile: 'README.md',
    enSourceFile: 'README.en.md',
    titles: {
      'zh-CN': '快速入门',
      'zh-TW': '快速入門',
      en: 'Quickstart',
      ja: 'クイックスタート',
    },
    descriptions: {
      'zh-CN': 'Plip .plipx 外部插件开发文档：能力类型、平台支持矩阵与 5 分钟快速入门示例。',
      'zh-TW': 'Plip .plipx 外部外掛開發文件：能力類型、平台支援矩陣與 5 分鐘快速入門範例。',
      en: 'Plip .plipx plugin development guide: capabilities, platform matrix, and 5-minute quickstart.',
      ja: 'Plip .plipx プラグイン開発ガイド：対応機能、プラットフォーム一覧、5分クイックスタート。',
    },
  },
  {
    slug: 'manifest-and-security',
    sourceFile: 'manifest-and-security.md',
    titles: {
      'zh-CN': 'Manifest 与安全模型',
      'zh-TW': 'Manifest 與安全模型',
      en: 'Manifest & Security',
      ja: 'Manifest とセキュリティ',
    },
    descriptions: {
      'zh-CN': 'manifest.json 完整字段规范、单色 SVG 图标与多语言、声明式配置与登录、沙箱安全模型与配额上限。',
      'zh-TW': 'manifest.json 完整欄位規範、單色 SVG 圖示與多語言、宣告式設定與登入、沙盒安全模型與配額上限。',
      en: 'Complete manifest.json schema, icons, localization, declarative settings/auth UI, sandbox security, and limits.',
      ja: 'manifest.json スキーマ、アイコン・多言語、宣言的設定/認証、サンドボックスセキュリティと上限。',
    },
  },
  {
    slug: 'source-plugins',
    sourceFile: 'source-plugins.md',
    titles: {
      'zh-CN': '内容源契约与 RPC',
      'zh-TW': '內容來源契約與 RPC',
      en: 'Source API & RPC',
      ja: 'ソース API と RPC',
    },
    descriptions: {
      'zh-CN': 'Web Worker 沙箱运行时、host.* RPC 参考、标准错误码与书源/媒体源/词典/笔记导出四大接口契约。',
      'zh-TW': 'Web Worker 沙盒執行環境、host.* RPC 參考、標準錯誤碼與書源/影音/詞典/筆記匯出四大介面契約。',
      en: 'Web Worker sandbox runtime, host.* RPC reference, error codes, and book/media/dictionary/export plugin contracts.',
      ja: 'Web Worker サンドボックス、host.* RPC リファレンス、エラーコード、4種類のソース契約。',
    },
  },
  {
    slug: 'testing-and-publishing',
    sourceFile: 'testing-and-publishing.md',
    titles: {
      'zh-CN': '测试、签名与发布',
      'zh-TW': '測試、簽章與發布',
      en: 'Testing & Publishing',
      ja: 'テスト・署名・公開',
    },
    descriptions: {
      'zh-CN': '插件单元测试、诊断面板排障、确定性 .plipx 打包、Ed25519 签名与去中心化 registry.json 发布指南。',
      'zh-TW': '外掛單元測試、診斷面板排錯、確定性 .plipx 打包、Ed25519 簽章與去中心化 registry.json 發布指南。',
      en: 'Unit testing, diagnostics, deterministic .plipx packing, Ed25519 signing, and publishing registry.json feeds.',
      ja: 'ユニットテスト、診断、決定論的 .plipx パッケージング、Ed25519 署名と registry.json 公開手順。',
    },
  },
];

const DOCS_UI_COPY = {
  'zh-CN': {
    siteSuffix: 'Plip · 插件开发文档',
    docsHomeTitle: '插件开发文档',
    backToPlugins: '返回插件目录',
    chaptersLabel: '文档章节',
    onThisPage: '本页目录',
    mobileMenuLabel: '章节与目录',
    previous: '上一篇',
    next: '下一篇',
    copyCode: '复制',
    copied: '已复制',
    copyFailed: '失败',
    viewOnGithub: '在 GitHub 查看源码',
    zhOnlyNote: '本章节详细规范目前提供中文技术文档（含 TypeScript 类型定义与完整代码示例）。',
  },
  'zh-TW': {
    siteSuffix: 'Plip · 外掛開發文件',
    docsHomeTitle: '外掛開發文件',
    backToPlugins: '返回外掛目錄',
    chaptersLabel: '文件章節',
    onThisPage: '本頁目錄',
    mobileMenuLabel: '章節與目錄',
    previous: '上一篇',
    next: '下一篇',
    copyCode: '複製',
    copied: '已複製',
    copyFailed: '失敗',
    viewOnGithub: '在 GitHub 檢視原始檔',
    zhOnlyNote: '本章節詳細規範目前提供中文技術文件（含 TypeScript 型別定義與完整程式碼範例）。',
  },
  en: {
    siteSuffix: 'Plip · Plugin Docs',
    docsHomeTitle: 'Plugin Development Docs',
    backToPlugins: 'Back to Plugins',
    chaptersLabel: 'Guide',
    onThisPage: 'On this page',
    mobileMenuLabel: 'Chapters & TOC',
    previous: 'Previous',
    next: 'Next',
    copyCode: 'Copy',
    copied: 'Copied',
    copyFailed: 'Failed',
    viewOnGithub: 'View source on GitHub',
    zhOnlyNote: 'This detailed specification is currently authored in Chinese with TypeScript interfaces and full code examples.',
  },
  ja: {
    siteSuffix: 'Plip · プラグイン開発ガイド',
    docsHomeTitle: 'プラグイン開発ガイド',
    backToPlugins: 'プラグイン一覧へ',
    chaptersLabel: 'ドキュメント',
    onThisPage: '目次',
    mobileMenuLabel: '章・目次',
    previous: '前へ',
    next: '次へ',
    copyCode: 'コピー',
    copied: '完了',
    copyFailed: '失敗',
    viewOnGithub: 'GitHub でソースを見る',
    zhOnlyNote: 'この詳細仕様は現在中国語で提供されています（TypeScript 定義とコード例を含む）。',
  },
};

const ALERT_TITLES = {
  NOTE: 'NOTE',
  TIP: 'TIP',
  IMPORTANT: 'IMPORTANT',
  WARNING: 'WARNING',
  CAUTION: 'CAUTION',
};

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function serializeInlineJson(value) {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('>', '\\u003e')
    .replaceAll('&', '\\u0026')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
}

/**
 * GitHub-compatible heading anchor slugifier (handles Chinese, Japanese, ASCII, inline code).
 */
export function slugifyHeading(rawText, seen = new Map()) {
  const plain = String(rawText ?? '')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_~]/g, '')
    .trim()
    .toLowerCase();
  const base = plain
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-')
    .replace(/^-+|-+$/g, '') || 'section';
  const count = seen.get(base) ?? 0;
  seen.set(base, count + 1);
  return count === 0 ? base : `${base}-${count}`;
}

function normalizeDocHref(rawHref, docsBasePath, headingIdPrefix = '') {
  const trimmed = String(rawHref ?? '').trim();
  if (!trimmed) return '#';
  if (/^(javascript|data|vbscript):/i.test(trimmed)) return '#';

  const base = docsBasePath.endsWith('/') ? docsBasePath : `${docsBasePath}/`;
  const pluginsBase = base.replace(/docs\/$/, '');

  if (trimmed.startsWith('#')) {
    return headingIdPrefix ? `#${headingIdPrefix}${trimmed.slice(1)}` : trimmed;
  }
  if (/^https?:\/\/plip\.ycheung\.cn\/plugins\/?$/i.test(trimmed)) {
    return pluginsBase;
  }
  if (/^https?:\/\//i.test(trimmed) || trimmed.startsWith('/')) {
    return trimmed;
  }

  const [filePart, hashPart] = trimmed.split('#');
  const hashSuffix = hashPart ? `#${hashPart}` : '';
  const cleaned = filePart.replace(/^\.\//, '');

  if (cleaned === 'README.md') return `${base}${hashSuffix}`;
  if (cleaned === 'README.en.md') return `${base}?lang=en${hashSuffix}`;
  if (cleaned === 'manifest-and-security.md') return `${base}manifest-and-security/${hashSuffix}`;
  if (cleaned === 'source-plugins.md') return `${base}source-plugins/${hashSuffix}`;
  if (cleaned === 'testing-and-publishing.md') return `${base}testing-and-publishing/${hashSuffix}`;

  if (filePart.startsWith('../../')) {
    const repoPath = filePart.replace(/^\.\.\/\.\.\//, '');
    return `${REPOSITORY_URL}/blob/main/${repoPath}${hashSuffix}`;
  }
  if (filePart.startsWith('../')) {
    const repoPath = filePart.replace(/^\.\.\//, 'docs/');
    return `${REPOSITORY_URL}/blob/main/${repoPath}${hashSuffix}`;
  }
  return `${REPOSITORY_URL}/blob/main/docs/plugin-development/${cleaned}${hashSuffix}`;
}

function renderInlineMarkdown(text, docsBasePath, headingIdPrefix = '') {
  // Tokenize inline code spans first so markdown symbols inside code stay literal.
  const codeSpans = [];
  let working = String(text ?? '').replace(/`([^`]+)`/g, (_m, code) => {
    const idx = codeSpans.length;
    codeSpans.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000CODE${idx}\u0000`;
  });

  // Tokenize links so URLs aren't mangled by emphasis rules.
  const links = [];
  working = working.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, href) => {
    const idx = links.length;
    const resolved = normalizeDocHref(href, docsBasePath, headingIdPrefix);
    const isExternal = /^https?:\/\//i.test(resolved);
    const renderedLabel = renderInlineFormattingOnly(escapeHtml(label));
    links.push(
      isExternal
        ? `<a href="${escapeHtml(resolved)}" target="_blank" rel="noopener noreferrer">${renderedLabel}</a>`
        : `<a href="${escapeHtml(resolved)}">${renderedLabel}</a>`,
    );
    return `\u0000LINK${idx}\u0000`;
  });

  working = renderInlineFormattingOnly(escapeHtml(working));

  working = working.replace(/\u0000LINK(\d+)\u0000/g, (_m, i) => links[Number(i)] ?? '');
  working = working.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codeSpans[Number(i)] ?? '');
  return working;
}

function renderInlineFormattingOnly(escaped) {
  return escaped
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/__([^_]+)__/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*]+)\*(?!\*)/g, '$1<em>$2</em>');
}

function parseTableCells(line) {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = [];
  let current = '';
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|';
      i += 1;
      continue;
    }
    if (ch === '`') inCode = !inCode;
    if (ch === '|' && !inCode) {
      cells.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableSeparatorLine(line) {
  const trimmed = line.trim();
  if (!trimmed.includes('|') || !trimmed.includes('-')) return false;
  const cells = parseTableCells(trimmed);
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell));
}

function parseTableAlignments(line) {
  return parseTableCells(line).map((cell) => {
    const left = cell.startsWith(':');
    const right = cell.endsWith(':');
    if (left && right) return 'center';
    if (right) return 'right';
    return 'left';
  });
}

/**
 * Compile a GitHub-Flavored Markdown document into clean semantic HTML + TOC metadata.
 */
export function renderMarkdownDocument(markdown, { docsBasePath = '/plugins/docs/', idPrefix = '', headingIdPrefix = '' } = {}) {
  const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  const headings = [];
  const seenSlugs = new Map();
  let pageTitle = '';
  let codeCounter = 0;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // Blank line
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Skip the GitHub-only language switcher blockquote (`> **语言 / Language:** ...` or `> **Language:** ...`)
    if (/^>\s*\*\*(?:语言\s*\/\s*Language|Language):\*\*/i.test(trimmed)) {
      while (i < lines.length && lines[i].trim().startsWith('>')) i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(?:---|\*\*\*|___)\s*$/.test(trimmed)) {
      html.push('<hr>');
      i += 1;
      continue;
    }

    // Fenced code block
    const fenceMatch = /^```([A-Za-z0-9_-]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const lang = fenceMatch[1] || '';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1; // closing ```
      const codeText = codeLines.join('\n');
      const codeId = `${idPrefix}code-${++codeCounter}`;
      const langBadge = lang ? `<span class="doc-code-lang">${escapeHtml(lang)}</span>` : '<span></span>';
      html.push(
        `<div class="doc-code-block"><div class="doc-code-head">${langBadge}<button type="button" class="btn-copy-code copy-code-btn" data-copy-target="${escapeHtml(codeId)}" data-i18n="copyCode">复制</button></div><pre role="region" tabindex="0"><code id="${escapeHtml(codeId)}"${lang ? ` class="language-${escapeHtml(lang)}"` : ''}>${escapeHtml(codeText)}</code></pre></div>`,
      );
      continue;
    }

    // Headings (# .. ####)
    const headingMatch = /^(#{1,4})\s+(.+?)\s*#*$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const rawHeading = headingMatch[2];
      const slug = `${headingIdPrefix}${slugifyHeading(rawHeading, seenSlugs)}`;
      const plainText = rawHeading
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[*_~]/g, '')
        .trim();
      if (level === 1 && !pageTitle) {
        pageTitle = plainText;
      }
      if (level === 2 || level === 3) {
        headings.push({ level, id: slug, text: plainText });
      }
      const rendered = renderInlineMarkdown(rawHeading, docsBasePath, headingIdPrefix);
      const anchor = level >= 2
        ? `<a class="doc-anchor" href="#${escapeHtml(slug)}" aria-label="${escapeHtml(plainText)}">#</a>`
        : '';
      html.push(`<h${level} id="${escapeHtml(slug)}">${rendered}${anchor}</h${level}>`);
      i += 1;
      continue;
    }

    // Blockquote or GitHub Alert (`> [!NOTE]`)
    if (trimmed.startsWith('>')) {
      const quoteLines = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const alertMatch = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i.exec(quoteLines[0] ?? '');
      if (alertMatch) {
        const kind = alertMatch[1].toUpperCase();
        const bodyLines = quoteLines.slice(1).filter((l) => l.trim().length > 0);
        const bodyHtml = bodyLines
          .map((p) => `<p>${renderInlineMarkdown(p, docsBasePath, headingIdPrefix)}</p>`)
          .join('');
        html.push(
          `<aside class="doc-callout" data-kind="${escapeHtml(kind.toLowerCase())}"><div class="doc-callout-title">${escapeHtml(ALERT_TITLES[kind] ?? kind)}</div>${bodyHtml}</aside>`,
        );
      } else {
        const bodyHtml = quoteLines
          .filter((l) => l.trim().length > 0)
          .map((p) => `<p>${renderInlineMarkdown(p, docsBasePath, headingIdPrefix)}</p>`)
          .join('');
        html.push(`<blockquote class="doc-quote">${bodyHtml}</blockquote>`);
      }
      continue;
    }

    // GFM Table
    if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
      const headerCells = parseTableCells(line);
      const alignments = parseTableAlignments(lines[i + 1]);
      i += 2;
      const bodyRows = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        bodyRows.push(parseTableCells(lines[i]));
        i += 1;
      }
      const thead = `<thead><tr>${headerCells
        .map((cell, idx) => {
          const align = alignments[idx];
          const attr = align && align !== 'left' ? ` style="text-align:${align}"` : '';
          return `<th scope="col"${attr}>${renderInlineMarkdown(cell, docsBasePath, headingIdPrefix)}</th>`;
        })
        .join('')}</tr></thead>`;
      const tbody = `<tbody>${bodyRows
        .map(
          (row) =>
            `<tr>${headerCells
              .map((_h, idx) => {
                const align = alignments[idx];
                const attr = align && align !== 'left' ? ` style="text-align:${align}"` : '';
                return `<td${attr}>${renderInlineMarkdown(row[idx] ?? '', docsBasePath, headingIdPrefix)}</td>`;
              })
              .join('')}</tr>`,
        )
        .join('')}</tbody>`;
      html.push(`<div class="doc-table-wrap" tabindex="0" role="region" aria-label="Table"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    // Unordered or Ordered List
    const listStart = /^(\s*)([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (listStart) {
      const ordered = /^\d+\./.test(listStart[2]);
      const tag = ordered ? 'ol' : 'ul';
      const items = [];
      while (i < lines.length) {
        const current = lines[i];
        if (!current.trim()) break;
        const itemMatch = ordered
          ? /^(\s*)\d+\.\s+(.*)$/.exec(current)
          : /^(\s*)[-*]\s+(.*)$/.exec(current);
        if (itemMatch) {
          const indent = itemMatch[1].length;
          const text = itemMatch[2];
          if (indent >= 2 && items.length > 0) {
            items[items.length - 1].sub.push(text);
          } else {
            items.push({ text, sub: [] });
          }
          i += 1;
        } else if (/^\s{2,}/.test(current) && items.length > 0) {
          items[items.length - 1].text += ` ${current.trim()}`;
          i += 1;
        } else {
          break;
        }
      }
      const listHtml = items
        .map((item) => {
          const subHtml = item.sub.length > 0
            ? `<ul>${item.sub.map((s) => `<li>${renderInlineMarkdown(s, docsBasePath, headingIdPrefix)}</li>`).join('')}</ul>`
            : '';
          return `<li>${renderInlineMarkdown(item.text, docsBasePath, headingIdPrefix)}${subHtml}</li>`;
        })
        .join('');
      html.push(`<${tag}>${listHtml}</${tag}>`);
      continue;
    }

    // Paragraph (collect consecutive non-structural lines)
    const paraLines = [];
    while (i < lines.length) {
      const cur = lines[i];
      const curTrim = cur.trim();
      if (!curTrim) break;
      if (
        /^#{1,4}\s+/.test(curTrim)
        || /^```/.test(curTrim)
        || curTrim.startsWith('>')
        || /^(?:---|\*\*\*|___)\s*$/.test(curTrim)
        || /^[-*]\s+/.test(curTrim)
        || /^\d+\.\s+/.test(curTrim)
        || (curTrim.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]))
      ) {
        break;
      }
      paraLines.push(curTrim);
      i += 1;
    }
    html.push(`<p>${renderInlineMarkdown(paraLines.join(' '), docsBasePath, headingIdPrefix)}</p>`);
  }

  return {
    title: pageTitle,
    html: html.join('\n'),
    headings,
  };
}

function renderDocPageHtml({
  page,
  pageIndex,
  docsBaseUrl,
  docsBasePath,
  pluginsBasePath,
  zhDoc,
  enDoc,
}) {
  const defaultNav = siteCopy(DEFAULT_LOCALE);
  const defaultUi = DOCS_UI_COPY[DEFAULT_LOCALE];
  const currentLang = SITE_LOCALES.find((item) => item.code === DEFAULT_LOCALE) ?? SITE_LOCALES[0];

  const base = docsBasePath.endsWith('/') ? docsBasePath : `${docsBasePath}/`;
  const pagePath = page.slug ? `${base}${page.slug}/` : base;
  const canonicalUrl = page.slug ? `${docsBaseUrl.replace(/\/+$/, '')}/${page.slug}/` : `${docsBaseUrl.replace(/\/+$/, '')}/`;
  const origin = new URL(canonicalUrl).origin;
  const homeUrl = `${origin}/`;
  const pluginsUrl = `${origin}${pluginsBasePath}`;
  const ogImageUrl = `${origin}/plip-plugins.webp`;
  const githubFileUrl = `${REPOSITORY_URL}/blob/main/docs/plugin-development/${page.sourceFile}`;

  const pageTitle = `${page.titles[DEFAULT_LOCALE]} · ${defaultUi.siteSuffix}`;
  const metaDescription = page.descriptions[DEFAULT_LOCALE];

  const langOptions = SITE_LOCALES.map(
    (item) => `<li><a href="?lang=${item.code}" lang="${item.code}" data-lang="${item.code}"${item.code === DEFAULT_LOCALE ? ' aria-current="true"' : ''}>${escapeHtml(item.label)}</a></li>`,
  ).join('');

  const chapterLinksHtml = DOC_PAGES.map((item) => {
    const href = item.slug ? `${base}${item.slug}/` : base;
    const isCurrent = item.slug === page.slug;
    return `<li><a href="${escapeHtml(href)}" data-chapter="${escapeHtml(item.slug || 'index')}"${isCurrent ? ' aria-current="page"' : ''}>${escapeHtml(item.titles[DEFAULT_LOCALE])}</a></li>`;
  }).join('');

  const renderTocItems = (headings) => headings
    .map((h) => `<li class="toc-l${h.level}"><a href="#${escapeHtml(h.id)}">${escapeHtml(h.text)}</a></li>`)
    .join('');

  const zhTocHtml = renderTocItems(zhDoc.headings);
  const enTocHtml = enDoc ? renderTocItems(enDoc.headings) : '';

  const prevPage = pageIndex > 0 ? DOC_PAGES[pageIndex - 1] : null;
  const nextPage = pageIndex < DOC_PAGES.length - 1 ? DOC_PAGES[pageIndex + 1] : null;
  const pagerHtml = (prevPage || nextPage)
    ? `<nav class="doc-pager" aria-label="Pagination">
        ${prevPage ? `<a class="doc-pager-card" href="${escapeHtml(prevPage.slug ? `${base}${prevPage.slug}/` : base)}"><span class="doc-pager-dir" data-i18n="previous">${escapeHtml(defaultUi.previous)}</span><strong data-chapter-title="${escapeHtml(prevPage.slug || 'index')}">${escapeHtml(prevPage.titles[DEFAULT_LOCALE])}</strong></a>` : '<span></span>'}
        ${nextPage ? `<a class="doc-pager-card doc-pager-next" href="${escapeHtml(nextPage.slug ? `${base}${nextPage.slug}/` : base)}"><span class="doc-pager-dir" data-i18n="next">${escapeHtml(defaultUi.next)}</span><strong data-chapter-title="${escapeHtml(nextPage.slug || 'index')}">${escapeHtml(nextPage.titles[DEFAULT_LOCALE])}</strong></a>` : '<span></span>'}
      </nav>`
    : '';

  const structuredData = serializeInlineJson({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'TechArticle',
        '@id': `${canonicalUrl}#article`,
        url: canonicalUrl,
        headline: page.titles.en,
        alternativeHeadline: page.titles['zh-CN'],
        description: page.descriptions.en,
        inLanguage: enDoc ? ['zh-Hans', 'en'] : ['zh-Hans'],
        image: ogImageUrl,
        isPartOf: {
          '@type': 'WebSite',
          '@id': `${homeUrl}#website`,
          name: 'Plip',
          url: homeUrl,
        },
        publisher: {
          '@type': 'Organization',
          '@id': `${homeUrl}#organization`,
          name: 'Plip',
          url: homeUrl,
          logo: `${origin}/plip-logo.png`,
          sameAs: [REPOSITORY_URL, COMMUNITY_PLUGINS_REPOSITORY_URL, OFFICIAL_X_URL],
        },
      },
      {
        '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Plip', item: homeUrl },
          { '@type': 'ListItem', position: 2, name: 'Plugins', item: pluginsUrl },
          { '@type': 'ListItem', position: 3, name: page.titles.en, item: canonicalUrl },
        ],
      },
    ],
  });

  const clientLocales = Object.fromEntries(
    SITE_LOCALES.map(({ code, label }) => {
      const nav = siteCopy(code);
      const ui = DOCS_UI_COPY[code] ?? defaultUi;
      const chapters = Object.fromEntries(
        DOC_PAGES.map((item) => [item.slug || 'index', item.titles[code] ?? item.titles[DEFAULT_LOCALE]]),
      );
      return [
        code,
        {
          label,
          homeAria: nav.homeAria,
          navAria: nav.navAria,
          webReader: nav.webReader,
          plugins: nav.plugins,
          languageAria: nav.languageAria,
          pageTitle: `${page.titles[code] ?? page.titles[DEFAULT_LOCALE]} · ${ui.siteSuffix}`,
          metaDescription: page.descriptions[code] ?? metaDescription,
          backToPlugins: ui.backToPlugins,
          chaptersLabel: ui.chaptersLabel,
          onThisPage: ui.onThisPage,
          mobileMenuLabel: ui.mobileMenuLabel,
          previous: ui.previous,
          next: ui.next,
          copyCode: ui.copyCode,
          copied: ui.copied,
          copyFailed: ui.copyFailed,
          viewOnGithub: ui.viewOnGithub,
          zhOnlyNote: ui.zhOnlyNote,
          chapters,
        },
      ];
    }),
  );

  const clientPayload = serializeInlineJson({
    cookieName: SITE_LANGUAGE_COOKIE,
    defaultLocale: DEFAULT_LOCALE,
    hasEnglishBody: Boolean(enDoc),
    locales: clientLocales,
  });

  const docsPageCss = `
button:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
  border-radius: .35rem;
}
code, pre {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
.wordmark-fallback {
  font-size: 1.05rem;
  font-weight: 730;
  letter-spacing: -.025em;
  color: var(--ink);
}
.masthead nav .nav-current {
  color: var(--ink);
  font-weight: 600;
}

.docs-page {
  padding-block: clamp(1.4rem, 3vw, 2.5rem) clamp(3rem, 6vw, 5rem);
}
.docs-layout {
  display: grid;
  grid-template-columns: 14.5rem minmax(0, 1fr);
  align-items: start;
  gap: clamp(1.75rem, 3.5vw, 3.5rem);
}

.docs-sidebar {
  position: sticky;
  top: 1.5rem;
  display: flex;
  flex-direction: column;
  gap: 1.35rem;
  max-height: calc(100dvh - 3rem);
  overflow-y: auto;
  padding-right: .35rem;
}
.docs-back {
  display: inline-flex;
  align-items: center;
  gap: .32rem;
  color: var(--muted);
  font-size: .82rem;
  font-weight: 520;
  text-decoration: none;
  transition: color .15s ease;
}
.docs-back:hover {
  color: var(--ink);
}
.docs-nav-group-label {
  font-size: .72rem;
  font-weight: 620;
  letter-spacing: .04em;
  color: var(--muted);
  margin-bottom: .45rem;
}
.docs-chapters,
.docs-toc {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: .15rem;
}
.docs-chapters a {
  display: block;
  padding: .42rem .68rem;
  border-radius: .6rem;
  color: var(--ink-soft);
  font-size: .83rem;
  font-weight: 500;
  text-decoration: none;
  transition: background-color .14s ease, color .14s ease;
}
.docs-chapters a:hover {
  color: var(--ink);
  background: var(--ctrl-fill);
}
.docs-chapters a[aria-current="page"] {
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}
.docs-toc-group {
  padding-top: 1rem;
  border-top: 1px solid var(--hairline);
}
.docs-toc a {
  display: block;
  padding: .24rem 0;
  color: var(--muted);
  font-size: .78rem;
  line-height: 1.45;
  text-decoration: none;
  transition: color .14s ease;
}
.docs-toc a:hover {
  color: var(--ink);
}
.docs-toc .toc-l3 a {
  padding-left: .75rem;
  font-size: .75rem;
  opacity: .9;
}

.doc-mobile-nav {
  display: none;
  margin-bottom: 1.25rem;
  border-radius: .9rem;
  background: var(--card);
  box-shadow: var(--elev-ctrl);
}
.doc-mobile-nav summary {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: .75rem;
  padding: .7rem .95rem;
  color: var(--ink);
  font-size: .84rem;
  font-weight: 580;
  cursor: pointer;
  list-style: none;
  user-select: none;
}
.doc-mobile-nav summary::-webkit-details-marker {
  display: none;
}
.doc-mobile-nav-chevron {
  transition: transform .2s ease;
  color: var(--muted);
}
.doc-mobile-nav[open] .doc-mobile-nav-chevron {
  transform: rotate(180deg);
}
.doc-mobile-nav-body {
  padding: 0 .95rem .9rem;
  border-top: 1px solid var(--hairline);
  display: grid;
  gap: 1rem;
  padding-top: .75rem;
}

.docs-main {
  min-width: 0;
  max-width: 49rem;
}
.doc-lang-banner {
  display: none;
  margin-bottom: 1.25rem;
  padding: .7rem .95rem;
  border-radius: .8rem;
  background: var(--muted-surface);
  color: var(--ink-soft);
  font-size: .81rem;
  line-height: 1.55;
}
.doc-lang-banner.is-visible {
  display: block;
}

.doc-prose {
  color: var(--ink-soft);
  font-size: .92rem;
  line-height: 1.74;
  overflow-wrap: break-word;
}
.doc-prose[hidden] {
  display: none;
}
.doc-prose h1 {
  margin: 0 0 1rem;
  color: var(--ink);
  font-size: clamp(1.5rem, 1.25rem + .85vw, 1.95rem);
  font-weight: 700;
  line-height: 1.24;
  letter-spacing: -.03em;
}
.doc-prose h2 {
  margin: 2.2rem 0 .75rem;
  padding-top: 1.4rem;
  border-top: 1px solid var(--hairline);
  color: var(--ink);
  font-size: 1.22rem;
  font-weight: 650;
  line-height: 1.32;
  letter-spacing: -.02em;
  scroll-margin-top: 1.25rem;
}
.doc-prose h1 + hr + h2,
.doc-prose h1 + p + hr + h2 {
  border-top: 0;
  padding-top: 0;
}
.doc-prose h3 {
  margin: 1.55rem 0 .55rem;
  color: var(--ink);
  font-size: 1.02rem;
  font-weight: 620;
  line-height: 1.36;
  scroll-margin-top: 1.25rem;
}
.doc-prose h4 {
  margin: 1.25rem 0 .45rem;
  color: var(--ink);
  font-size: .92rem;
  font-weight: 620;
  scroll-margin-top: 1.25rem;
}
.doc-anchor {
  margin-left: .4rem;
  color: var(--muted);
  font-weight: 400;
  text-decoration: none;
  opacity: 0;
  transition: opacity .14s ease, color .14s ease;
}
.doc-prose :is(h2, h3, h4):hover .doc-anchor,
.doc-anchor:focus-visible {
  opacity: .75;
}
.doc-anchor:hover {
  color: var(--accent);
  opacity: 1;
}
.doc-prose p {
  margin: .75rem 0;
  text-wrap: pretty;
}
.doc-prose hr {
  border: 0;
  border-top: 1px solid var(--hairline);
  margin: 1.75rem 0;
}
.doc-prose a:not(.doc-anchor) {
  color: var(--accent);
  text-decoration: none;
  text-underline-offset: 2px;
}
.doc-prose a:not(.doc-anchor):hover {
  text-decoration: underline;
}
.doc-prose strong {
  color: var(--ink);
  font-weight: 620;
}
.doc-prose ul,
.doc-prose ol {
  margin: .7rem 0;
  padding-left: 1.35rem;
}
.doc-prose li {
  margin: .32rem 0;
}
.doc-prose li > ul {
  margin: .25rem 0;
}
.doc-prose :not(pre) > code {
  padding: .12rem .38rem;
  border-radius: .38rem;
  background: var(--ctrl-fill);
  color: var(--ink);
  font-size: .83em;
}

.doc-callout {
  margin: 1.15rem 0;
  padding: .85rem 1rem;
  border-radius: .85rem;
  background: var(--muted-surface);
  font-size: .86rem;
  line-height: 1.65;
}
.doc-callout[data-kind="warning"],
.doc-callout[data-kind="caution"] {
  background: color-mix(in srgb, #f59e0b 10%, var(--muted-surface));
}
.doc-callout[data-kind="tip"] {
  background: var(--accent-soft);
}
.doc-callout-title {
  font-size: .72rem;
  font-weight: 700;
  letter-spacing: .06em;
  color: var(--accent);
  margin-bottom: .28rem;
}
.doc-callout[data-kind="warning"] .doc-callout-title,
.doc-callout[data-kind="caution"] .doc-callout-title {
  color: #b45309;
}
@media (prefers-color-scheme: dark) {
  .doc-callout[data-kind="warning"] .doc-callout-title,
  .doc-callout[data-kind="caution"] .doc-callout-title {
    color: #fbbf24;
  }
}
.doc-callout p {
  margin: .25rem 0 0;
}
.doc-quote {
  margin: 1rem 0;
  padding: .2rem 0 .2rem .95rem;
  border-left: 2px solid var(--hairline);
  color: var(--muted);
}

.doc-table-wrap {
  margin: 1.1rem 0;
  width: 100%;
  overflow-x: auto;
  border-radius: .85rem;
  background: var(--card);
  box-shadow: var(--elev-card);
}
.doc-table-wrap:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}
.doc-prose table {
  width: 100%;
  border-collapse: collapse;
  font-size: .83rem;
  line-height: 1.55;
}
.doc-prose th,
.doc-prose td {
  padding: .65rem .85rem;
  border-bottom: 1px solid var(--hairline);
  vertical-align: top;
  text-align: left;
}
.doc-prose th {
  color: var(--ink);
  font-weight: 600;
  background: var(--muted-surface);
  white-space: nowrap;
}
.doc-prose tr:last-child td {
  border-bottom: 0;
}

.doc-code-block {
  margin: 1.05rem 0;
  border-radius: .85rem;
  background: var(--muted-surface);
  overflow: hidden;
}
.doc-code-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: .5rem;
  padding: .42rem .55rem .42rem .9rem;
  border-bottom: 1px solid var(--hairline);
}
.doc-code-lang {
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  font-size: .72rem;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: .04em;
  color: var(--muted);
}
.btn-copy-code {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 1.65rem;
  padding: .15rem .68rem;
  border: 0;
  border-radius: 999px;
  background: var(--card);
  color: var(--ink-soft);
  font: 520 .73rem/1.2 inherit;
  cursor: pointer;
  box-shadow: var(--elev-ctrl);
  transition: color .14s ease, box-shadow .14s ease;
}
.btn-copy-code:hover {
  color: var(--ink);
  box-shadow: var(--elev-card);
}
.btn-copy-code.is-copied {
  background: var(--accent-soft);
  color: var(--accent);
  box-shadow: none;
}
.doc-code-block pre {
  margin: 0;
  padding: .9rem 1rem;
  overflow-x: auto;
  font-size: .81rem;
  line-height: 1.6;
  color: var(--ink);
}
.doc-code-block pre:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: -2px;
}

.doc-footer-meta {
  margin-top: 2.25rem;
  padding-top: 1.25rem;
  border-top: 1px solid var(--hairline);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: .75rem;
  font-size: .8rem;
}
.doc-source-link {
  display: inline-flex;
  align-items: center;
  gap: .3rem;
  color: var(--muted);
  text-decoration: none;
  transition: color .14s ease;
}
.doc-source-link:hover {
  color: var(--ink);
}

.doc-pager {
  margin-top: 1.5rem;
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: .85rem;
}
.doc-pager-card {
  display: flex;
  flex-direction: column;
  gap: .22rem;
  padding: .9rem 1.05rem;
  border-radius: .9rem;
  background: var(--card);
  box-shadow: var(--elev-card);
  text-decoration: none;
  transition: box-shadow .16s ease, transform .16s ease;
}
.doc-pager-card:hover {
  box-shadow: var(--elev-menu);
  transform: translateY(-1px);
}
.doc-pager-next {
  text-align: right;
  align-items: flex-end;
}
.doc-pager-dir {
  font-size: .74rem;
  color: var(--muted);
}
.doc-pager-card strong {
  font-size: .88rem;
  font-weight: 600;
  color: var(--ink);
}

@media (max-width: 56rem) {
  .docs-layout {
    grid-template-columns: minmax(0, 1fr);
    gap: 0;
  }
  .docs-sidebar {
    display: none;
  }
  .doc-mobile-nav {
    display: block;
  }
  .docs-main {
    max-width: none;
  }
}

@media (max-width: 36rem) {
  .docs-page {
    padding-block: 1.15rem 2.5rem;
  }
  .doc-pager {
    grid-template-columns: minmax(0, 1fr);
  }
  .doc-pager-next {
    text-align: left;
    align-items: flex-start;
  }
}
`.trim();

  return `<!doctype html>
<html lang="${DEFAULT_LOCALE}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="description" content="${escapeHtml(metaDescription)}">
  <meta name="robots" content="index, follow, max-image-preview:large, max-snippet:-1">
  <meta name="theme-color" content="#ffffff" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#10151f" media="(prefers-color-scheme: dark)">
  <title>${escapeHtml(pageTitle)}</title>
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}">
  <link rel="alternate" type="text/plain" href="/llms.txt" title="LLMs.txt">
  <link rel="alternate" type="text/plain" href="/llms-full.txt" title="LLMs-Full.txt">
  <link rel="icon" href="/plip-logo.png">
  <meta property="og:type" content="article">
  <meta property="og:site_name" content="Plip">
  <meta property="og:title" content="${escapeHtml(pageTitle)}">
  <meta property="og:description" content="${escapeHtml(metaDescription)}">
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}">
  <meta property="og:locale" content="zh_CN">
  <meta property="og:locale:alternate" content="zh_TW">
  <meta property="og:locale:alternate" content="en_US">
  <meta property="og:locale:alternate" content="ja_JP">
  <meta property="og:image" content="${escapeHtml(ogImageUrl)}">
  <meta property="og:image:type" content="image/webp">
  <meta property="og:image:width" content="1280">
  <meta property="og:image:height" content="800">
  <meta property="og:image:alt" content="${escapeHtml(pageTitle)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:site" content="${OFFICIAL_X_HANDLE}">
  <meta name="twitter:creator" content="${OFFICIAL_X_HANDLE}">
  <meta name="twitter:title" content="${escapeHtml(pageTitle)}">
  <meta name="twitter:description" content="${escapeHtml(metaDescription)}">
  <meta name="twitter:image" content="${escapeHtml(ogImageUrl)}">
  <meta name="twitter:image:alt" content="${escapeHtml(pageTitle)}">
  <script type="application/ld+json">${structuredData}</script>
  <style>
${OFFICIAL_SITE_CSS}

${docsPageCss}
  </style>
</head>
<body>
  <header>
    <div class="shell masthead">
      <a class="wordmark" href="/" aria-label="${escapeHtml(defaultNav.homeAria)}" data-i18n-aria="homeAria"><img src="/plip-logo.png" width="68" height="68" alt=""></a>
      <nav aria-label="${escapeHtml(defaultNav.navAria)}" data-i18n-aria="navAria"><a class="web-reader-link" href="/app/" data-i18n="webReader">${escapeHtml(defaultNav.webReader)}<svg class="nav-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 21a9.004 9.004 0 0 0 8.716-6.747M12 21a9.004 9.004 0 0 1-8.716-6.747M12 21c2.485 0 4.5-4.03 4.5-9S14.485 3 12 3m0 18c-2.485 0-4.5-4.03-4.5-9S9.515 3 12 3m0 0a8.997 8.997 0 0 1 7.843 4.582M12 3a8.997 8.997 0 0 0-7.843 4.582m15.686 0A11.953 11.953 0 0 1 12 10.5c-2.998 0-5.74-1.1-7.843-2.918m15.686 0A8.959 8.959 0 0 1 21 12c0 .778-.099 1.533-.284 2.253m0 0A17.919 17.919 0 0 1 12 16.5c-3.162 0-6.133-.815-8.716-2.247m0 0A9.015 9.015 0 0 1 3 12c0-1.605.42-3.113 1.157-4.418"/></svg></a><a class="nav-current" href="${escapeHtml(pluginsBasePath)}" data-i18n="plugins">${escapeHtml(defaultNav.plugins)}<svg class="nav-icon" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.75 6A2.25 2.25 0 0 1 6 3.75h2.25A2.25 2.25 0 0 1 10.5 6v2.25a2.25 2.25 0 0 1-2.25 2.25H6a2.25 2.25 0 0 1-2.25-2.25V6ZM3.75 15.75A2.25 2.25 0 0 1 6 13.5h2.25a2.25 2.25 0 0 1 2.25 2.25V18a2.25 2.25 0 0 1-2.25 2.25H6A2.25 2.25 0 0 1 3.75 18v-2.25ZM13.5 6a2.25 2.25 0 0 1 2.25-2.25H18A2.25 2.25 0 0 1 20.25 6v2.25A2.25 2.25 0 0 1 18 10.5h-2.25a2.25 2.25 0 0 1-2.25-2.25V6ZM13.5 15.75a2.25 2.25 0 0 1 2.25-2.25H18a2.25 2.25 0 0 1 2.25 2.25V18A2.25 2.25 0 0 1 18 20.25h-2.25A2.25 2.25 0 0 1 13.5 18v-2.25Z"/></svg></a><a class="nav-github" href="${REPOSITORY_URL}" target="_blank" rel="noopener noreferrer"><svg class="github-icon" viewBox="0 0 16 16" width="15" height="15" fill="currentColor" aria-hidden="true"><path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg>GitHub</a><details class="lang-menu"><summary aria-label="${escapeHtml(defaultNav.languageAria)}" data-i18n-aria="languageAria"><span class="lang-icon" aria-hidden="true"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="m10.5 21 5.25-11.25L21 21m-9-3h7.5M3 5.621a48.474 48.474 0 0 1 6-.371m0 0c1.12 0 2.233.038 3.334.114M9 5.25V3m3.334 2.364C11.176 10.658 7.69 15.08 3 17.502m9.334-12.138c.896.061 1.785.147 2.666.257m-4.589 8.495a18.023 18.023 0 0 1-3.827-5.802"/></svg></span><span class="lang-current">${escapeHtml(currentLang.label)}</span></summary><ul class="lang-list">${langOptions}</ul></details></nav>
    </div>
  </header>
  <main class="shell docs-page" data-doc-path="${escapeHtml(pagePath)}">
    <details class="doc-mobile-nav">
      <summary>
        <span data-i18n="mobileMenuLabel">${escapeHtml(defaultUi.mobileMenuLabel)}</span>
        <svg class="doc-mobile-nav-chevron" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m19.5 8.25-7.5 7.5-7.5-7.5"/></svg>
      </summary>
      <div class="doc-mobile-nav-body">
        <a class="docs-back" href="${escapeHtml(pluginsBasePath)}"><svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 15 7.5 10l5-5"/></svg><span data-i18n="backToPlugins">${escapeHtml(defaultUi.backToPlugins)}</span></a>
        <nav aria-label="${escapeHtml(defaultUi.chaptersLabel)}" data-i18n-aria="chaptersLabel">
          <div class="docs-nav-group-label" data-i18n="chaptersLabel">${escapeHtml(defaultUi.chaptersLabel)}</div>
          <ul class="docs-chapters">${chapterLinksHtml}</ul>
        </nav>
        ${zhTocHtml ? `<div class="docs-toc-group"><div class="docs-nav-group-label" data-i18n="onThisPage">${escapeHtml(defaultUi.onThisPage)}</div><ul class="docs-toc" data-toc-lang="zh">${zhTocHtml}</ul>${enTocHtml ? `<ul class="docs-toc" data-toc-lang="en" hidden>${enTocHtml}</ul>` : ''}</div>` : ''}
      </div>
    </details>
    <div class="docs-layout">
      <aside class="docs-sidebar" aria-label="${escapeHtml(defaultUi.chaptersLabel)}" data-i18n-aria="chaptersLabel">
        <a class="docs-back" href="${escapeHtml(pluginsBasePath)}"><svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 15 7.5 10l5-5"/></svg><span data-i18n="backToPlugins">${escapeHtml(defaultUi.backToPlugins)}</span></a>
        <nav>
          <div class="docs-nav-group-label" data-i18n="chaptersLabel">${escapeHtml(defaultUi.chaptersLabel)}</div>
          <ul class="docs-chapters">${chapterLinksHtml}</ul>
        </nav>
        ${zhTocHtml ? `<div class="docs-toc-group"><div class="docs-nav-group-label" data-i18n="onThisPage">${escapeHtml(defaultUi.onThisPage)}</div><ul class="docs-toc" data-toc-lang="zh">${zhTocHtml}</ul>${enTocHtml ? `<ul class="docs-toc" data-toc-lang="en" hidden>${enTocHtml}</ul>` : ''}</div>` : ''}
      </aside>
      <div class="docs-main">
        ${!enDoc ? `<div class="doc-lang-banner" data-zh-only-banner data-i18n="zhOnlyNote">${escapeHtml(defaultUi.zhOnlyNote)}</div>` : ''}
        <article class="doc-prose" data-doc-lang="zh" lang="zh-CN">
${zhDoc.html}
        </article>
        ${enDoc ? `<article class="doc-prose" data-doc-lang="en" lang="en" hidden>\n${enDoc.html}\n        </article>` : ''}
        ${pagerHtml}
        <div class="doc-footer-meta">
          <a class="docs-back" href="${escapeHtml(pluginsBasePath)}"><svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 15 7.5 10l5-5"/></svg><span data-i18n="backToPlugins">${escapeHtml(defaultUi.backToPlugins)}</span></a>
          <a class="doc-source-link" href="${escapeHtml(githubFileUrl)}" target="_blank" rel="noopener noreferrer"><span data-i18n="viewOnGithub">${escapeHtml(defaultUi.viewOnGithub)}</span><svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5 8.5 3.5M4.5 3.5h4v4"/></svg></a>
        </div>
      </div>
    </div>
    <span class="sr-only" role="status" aria-live="polite" id="doc-copy-status"></span>
  </main>
  <script>
    (() => {
      const DATA = ${clientPayload};
      const localeCodes = Object.keys(DATA.locales);

      function normalizeLocale(tag) {
        if (typeof tag !== 'string') return null;
        const trimmed = tag.trim();
        if (!trimmed) return null;
        if (DATA.locales[trimmed]) return trimmed;
        try {
          const parsed = new Intl.Locale(trimmed);
          if (parsed.language === 'zh') {
            return parsed.maximize().script === 'Hant' ? 'zh-TW' : 'zh-CN';
          }
          if (parsed.language === 'ja') return 'ja';
          if (parsed.language === 'en') return 'en';
        } catch {
          const lower = trimmed.toLowerCase();
          if (lower.startsWith('zh-tw') || lower.startsWith('zh-hk') || lower.startsWith('zh-mo') || lower.includes('hant')) return 'zh-TW';
          if (lower.startsWith('zh')) return 'zh-CN';
          if (lower.startsWith('ja')) return 'ja';
          if (lower.startsWith('en')) return 'en';
        }
        return null;
      }

      function readCookie(name) {
        const prefix = name + '=';
        for (const part of document.cookie.split(';')) {
          const trimmed = part.trim();
          if (trimmed.startsWith(prefix)) {
            try { return decodeURIComponent(trimmed.slice(prefix.length)); } catch { return null; }
          }
        }
        return null;
      }

      function writeCookie(locale) {
        try {
          const secure = location.protocol === 'https:' ? '; Secure' : '';
          document.cookie = DATA.cookieName + '=' + encodeURIComponent(locale) + '; Path=/; Max-Age=31536000; SameSite=Lax' + secure;
        } catch {}
      }

      function resolveInitialLocale() {
        try {
          const params = new URLSearchParams(location.search);
          const fromQuery = normalizeLocale(params.get('lang'));
          if (fromQuery) {
            writeCookie(fromQuery);
            return fromQuery;
          }
        } catch {}
        const fromCookie = normalizeLocale(readCookie(DATA.cookieName));
        if (fromCookie) return fromCookie;
        const langs = Array.isArray(navigator.languages) && navigator.languages.length
          ? navigator.languages
          : [navigator.language];
        for (const lang of langs) {
          const resolved = normalizeLocale(lang);
          if (resolved) return resolved;
        }
        return DATA.defaultLocale;
      }

      let activeLocale = DATA.defaultLocale;
      let lastAnnouncement = '';
      const statusRegion = document.getElementById('doc-copy-status');

      function announceCopy(message) {
        if (!statusRegion) return;
        let nextMsg = message;
        if (nextMsg === lastAnnouncement) nextMsg += '\u00A0';
        lastAnnouncement = nextMsg;
        statusRegion.textContent = '';
        requestAnimationFrame(() => { statusRegion.textContent = nextMsg; });
      }

      function applyLocale(locale, persist) {
        const next = DATA.locales[locale] ? locale : DATA.defaultLocale;
        const copy = DATA.locales[next];
        activeLocale = next;
        document.documentElement.lang = next;
        document.title = copy.pageTitle;
        const metaDesc = document.querySelector('meta[name="description"]');
        if (metaDesc) metaDesc.setAttribute('content', copy.metaDescription);

        document.querySelectorAll('[data-i18n]').forEach((el) => {
          const key = el.getAttribute('data-i18n');
          if (!key || typeof copy[key] !== 'string') return;
          if (el.querySelector('svg')) {
            const textNode = Array.from(el.childNodes).find((node) => node.nodeType === 3);
            if (textNode) { textNode.textContent = copy[key]; return; }
          }
          el.textContent = copy[key];
        });
        document.querySelectorAll('[data-i18n-aria]').forEach((el) => {
          const key = el.getAttribute('data-i18n-aria');
          if (key && typeof copy[key] === 'string') el.setAttribute('aria-label', copy[key]);
        });
        document.querySelectorAll('[data-chapter]').forEach((el) => {
          const id = el.getAttribute('data-chapter');
          if (id && copy.chapters[id]) el.textContent = copy.chapters[id];
        });
        document.querySelectorAll('[data-chapter-title]').forEach((el) => {
          const id = el.getAttribute('data-chapter-title');
          if (id && copy.chapters[id]) el.textContent = copy.chapters[id];
        });

        const preferEnBody = DATA.hasEnglishBody && (next === 'en' || next === 'ja');
        document.querySelectorAll('[data-doc-lang]').forEach((article) => {
          const lang = article.getAttribute('data-doc-lang');
          article.hidden = preferEnBody ? lang !== 'en' : lang !== 'zh';
        });
        document.querySelectorAll('[data-toc-lang]').forEach((toc) => {
          const lang = toc.getAttribute('data-toc-lang');
          toc.hidden = preferEnBody ? lang !== 'en' : lang !== 'zh';
        });
        const banner = document.querySelector('[data-zh-only-banner]');
        if (banner) {
          banner.classList.toggle('is-visible', !DATA.hasEnglishBody && (next === 'en' || next === 'ja'));
        }

        const currentLabel = document.querySelector('.lang-current');
        if (currentLabel) currentLabel.textContent = copy.label;
        document.querySelectorAll('.lang-list a[data-lang]').forEach((link) => {
          if (link.getAttribute('data-lang') === next) link.setAttribute('aria-current', 'true');
          else link.removeAttribute('aria-current');
        });
        if (persist) writeCookie(next);
      }

      const wordmarkImg = document.querySelector('.wordmark img');
      if (wordmarkImg) {
        const showFallback = () => {
          if (wordmarkImg.dataset.fallbackApplied) return;
          wordmarkImg.dataset.fallbackApplied = '1';
          wordmarkImg.style.display = 'none';
          const span = document.createElement('span');
          span.className = 'wordmark-fallback';
          span.textContent = 'Plip';
          wordmarkImg.parentElement && wordmarkImg.parentElement.appendChild(span);
        };
        wordmarkImg.addEventListener('error', showFallback);
        if (wordmarkImg.complete && wordmarkImg.naturalWidth === 0) showFallback();
      }

      const langMenu = document.querySelector('.lang-menu');
      const mobileNav = document.querySelector('.doc-mobile-nav');
      document.addEventListener('click', async (event) => {
        const langLink = event.target.closest('.lang-list a[data-lang]');
        if (langLink) {
          event.preventDefault();
          const chosen = langLink.getAttribute('data-lang');
          if (chosen && localeCodes.includes(chosen)) {
            applyLocale(chosen, true);
            try {
              const nextUrl = new URL(location.href);
              nextUrl.searchParams.delete('lang');
              history.replaceState(null, '', nextUrl);
            } catch {}
          }
          if (langMenu) langMenu.removeAttribute('open');
          return;
        }
        if (langMenu && langMenu.hasAttribute('open') && !langMenu.contains(event.target)) {
          langMenu.removeAttribute('open');
        }
        if (mobileNav && mobileNav.hasAttribute('open') && event.target.closest('.doc-mobile-nav a')) {
          mobileNav.removeAttribute('open');
        }

        const btn = event.target.closest('.copy-code-btn');
        if (!btn) return;
        const targetId = btn.getAttribute('data-copy-target');
        const codeEl = targetId && document.getElementById(targetId);
        if (!codeEl) return;
        const text = codeEl.innerText || codeEl.textContent || '';
        const copy = DATA.locales[activeLocale] || DATA.locales[DATA.defaultLocale];
        let ok = false;
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            ok = true;
          }
        } catch {}
        if (!ok) {
          const prevFocus = document.activeElement;
          try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            ok = document.execCommand('copy');
            ta.remove();
          } catch {}
          if (prevFocus && typeof prevFocus.focus === 'function') {
            try { prevFocus.focus({ preventScroll: true }); } catch {}
          }
        }
        const msg = ok ? copy.copied : copy.copyFailed;
        btn.classList.toggle('is-copied', ok);
        btn.textContent = msg;
        announceCopy(msg);
        clearTimeout(btn._copyTimer);
        btn._copyTimer = setTimeout(() => {
          btn.classList.remove('is-copied');
          const latest = DATA.locales[activeLocale] || DATA.locales[DATA.defaultLocale];
          btn.textContent = latest.copyCode;
          if (statusRegion) statusRegion.textContent = '';
        }, 1600);
      });

      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && langMenu && langMenu.hasAttribute('open')) {
          langMenu.removeAttribute('open');
        }
      });

      const initial = resolveInitialLocale();
      if (initial !== DATA.defaultLocale) applyLocale(initial, false);
    })();
  </script>
</body>
</html>
`;
}

/**
 * Generate all static plugin development documentation HTML files into `<outDir>/docs/`.
 */
export function buildPluginDocsPages({
  outDir,
  baseUrl = 'https://plip.ycheung.cn/plugins',
  docsSourceDir = DEFAULT_DOCS_SOURCE_DIR,
} = {}) {
  const absSource = resolve(docsSourceDir);
  if (!existsSync(absSource)) {
    throw new Error(`Plugin docs source directory not found: ${absSource}`);
  }
  const normalizedBase = baseUrl.replace(/\/+$/, '');
  const parsed = new URL(`${normalizedBase}/`);
  const pluginsBasePath = parsed.pathname.endsWith('/') ? parsed.pathname : `${parsed.pathname}/`;
  const docsBasePath = `${pluginsBasePath}docs/`;
  const docsBaseUrl = `${normalizedBase}/docs/`;

  const docsOutDir = join(resolve(outDir), 'docs');
  mkdirSync(docsOutDir, { recursive: true });

  const written = [];
  for (let idx = 0; idx < DOC_PAGES.length; idx += 1) {
    const page = DOC_PAGES[idx];
    const zhPath = join(absSource, page.sourceFile);
    if (!existsSync(zhPath)) {
      throw new Error(`Missing plugin doc source file: ${zhPath}`);
    }
    const zhMd = readFileSync(zhPath, 'utf8');
    const zhDoc = renderMarkdownDocument(zhMd, { docsBasePath, idPrefix: 'zh-' });

    let enDoc = null;
    if (page.enSourceFile) {
      const enPath = join(absSource, page.enSourceFile);
      if (existsSync(enPath)) {
        enDoc = renderMarkdownDocument(readFileSync(enPath, 'utf8'), {
          docsBasePath,
          idPrefix: 'en-',
          headingIdPrefix: 'en-',
        });
      }
    }

    const html = renderDocPageHtml({
      page,
      pageIndex: idx,
      docsBaseUrl,
      docsBasePath,
      pluginsBasePath,
      zhDoc,
      enDoc,
    });

    const pageDir = page.slug ? join(docsOutDir, page.slug) : docsOutDir;
    mkdirSync(pageDir, { recursive: true });
    const filePath = join(pageDir, 'index.html');
    writeFileSync(filePath, html, 'utf8');
    written.push({
      slug: page.slug,
      path: filePath,
      url: page.slug ? `${docsBaseUrl}${page.slug}/` : docsBaseUrl,
    });
  }

  return {
    docsOutDir,
    docsBaseUrl,
    pages: written,
  };
}
