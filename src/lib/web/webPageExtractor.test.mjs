import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  detectBlockedOrInterstitialHtml,
  evaluateExtractionQuality,
  isSpaHeavyUrl,
  shouldPreferDesktopUa,
} from './webQuality.ts';
import {
  findMatchingSiteRule,
  registerSiteExtractionRule,
} from './siteAdapters.ts';
import {
  imageIdentityKey,
  resolveImageUrl,
  splitWebBlocksIntoChapters,
} from './webBlockConverter.ts';
import { isBlockedWebPageHost } from '../../../server/webpage-api.mjs';

test('webQuality detects CAPTCHA, JS gate, login wall, and empty SPA shells accurately', () => {
  assert.deepEqual(
    detectBlockedOrInterstitialHtml('<html><head><title>Just a moment...</title></head><body>Cloudflare checking if the site connection is secure</body></html>'),
    { blocked: true, reason: 'captcha' },
  );
  assert.deepEqual(
    detectBlockedOrInterstitialHtml('<html><body><noscript>You need to enable JavaScript to run this app.</noscript><div id="root"></div></body></html>'),
    { blocked: true, reason: 'js_required' },
  );
  assert.deepEqual(
    detectBlockedOrInterstitialHtml('<html><body><div>请先登录后即可查看全文</div></body></html>'),
    { blocked: true, reason: 'login_wall' },
  );
  assert.deepEqual(
    detectBlockedOrInterstitialHtml('<html><body><div id="__next"></div><script id="__NEXT_DATA__">{}</script></body></html>'),
    { blocked: true, reason: 'spa_shell' },
  );
  // Real long article mentioning "cloudflare" must NOT be falsely treated as blocked.
  const longArticle = `<html><body><article>${'<p>This article explains how Cloudflare Workers and WebViews cooperate in modern readers. </p>'.repeat(30)}</article></body></html>`;
  assert.deepEqual(detectBlockedOrInterstitialHtml(longArticle), { blocked: false });
});

test('evaluateExtractionQuality passes rich static articles and escalates thin/unhydrated/teaser pages', () => {
  const richBlocks = [
    { type: 'heading', level: 1, text: 'Deep Dive into Local-First Web Readers' },
    { type: 'paragraph', text: 'A modern reader combines fast static HTTP fetching with layout-aware WebView snapshots so that both plain blogs and complex JavaScript applications parse reliably.' },
    { type: 'paragraph', text: 'When a page includes tables, code blocks, and mathematical notation, preserving structure allows clean typography, accurate full-text search, and smooth offline synchronization.' },
    { type: 'table', headers: ['Mode', 'Latency'], rows: [['Static HTTP', '180ms'], ['Native WebView', '950ms']] },
    { type: 'code', language: 'rust', text: 'pub fn parse_page(html: &str) -> Vec<Block> { todo!() }' },
  ];
  const richReport = evaluateExtractionQuality('<html><body><p>ok</p></body></html>', richBlocks, 'https://blog.example.com/post');
  assert.equal(richReport.needsWebView, false);
  assert.ok(richReport.substantiveChars > 400);

  const thinBlocks = [
    { type: 'paragraph', text: '展开全文，打开 App 阅读更多内容' },
  ];
  const thinReport = evaluateExtractionQuality('<html><body><img data-src="a.jpg"><img data-src="b.jpg"><img data-src="c.jpg"><img data-src="d.jpg"></body></html>', thinBlocks, 'https://zhuanlan.zhihu.com/p/12345');
  assert.equal(thinReport.needsWebView, true);
  assert.ok(thinReport.reasons.includes('truncated_teaser'));
  assert.ok(thinReport.reasons.includes('unhydrated_lazy_media'));
  assert.ok(thinReport.reasons.includes('spa_heavy_domain'));
});

test('siteAdapters match Chinese, technical, and runtime-registered custom rules cleanly', () => {
  assert.equal(findMatchingSiteRule('https://mp.weixin.qq.com/s/abc123')?.id, 'wechat');
  assert.equal(findMatchingSiteRule('https://zhuanlan.zhihu.com/p/998877')?.id, 'zhihu');
  assert.equal(findMatchingSiteRule('https://juejin.cn/post/7123456')?.id, 'juejin');
  assert.equal(findMatchingSiteRule('https://sspai.com/post/88001')?.id, 'sspai');
  assert.equal(findMatchingSiteRule('https://www.yuque.com/team/doc/slug')?.preferWebView, true);
  assert.equal(findMatchingSiteRule('https://arxiv.org/html/2401.00001v1')?.id, 'ar5iv');
  assert.equal(findMatchingSiteRule('https://arxiv.org/abs/2401.00001'), null);

  assert.equal(isSpaHeavyUrl('https://x.com/user/status/123'), true);
  assert.equal(shouldPreferDesktopUa('https://www.zhihu.com/question/123'), true);
  assert.equal(shouldPreferDesktopUa('https://example.org/essay'), false);

  registerSiteExtractionRule({
    id: 'custom-docs',
    name: 'Custom Docs',
    hosts: ['docs.acme.dev'],
    contentSelectors: ['main.doc-body'],
  });
  assert.equal(findMatchingSiteRule('https://docs.acme.dev/guide/intro')?.id, 'custom-docs');
});

test('splitWebBlocksIntoChapters keeps short articles single-chapter and splits long H2 essays', () => {
  const shortBlocks = [
    { type: 'heading', level: 1, text: 'Quick Note' },
    { type: 'heading', level: 2, text: 'Part 1' },
    { type: 'paragraph', text: 'Short paragraph.' },
    { type: 'heading', level: 2, text: 'Part 2' },
    { type: 'paragraph', text: 'Another short paragraph.' },
    { type: 'heading', level: 2, text: 'Part 3' },
    { type: 'paragraph', text: 'Final short paragraph.' },
  ];
  const single = splitWebBlocksIntoChapters('book-short', 'Quick Note', shortBlocks);
  assert.equal(single.length, 1);

  const chunk = '这是一段用于测试长文自动分章功能的充实正文内容，包含完整的句子结构与技术背景说明。'.repeat(55);
  const longBlocks = [
    { type: 'heading', level: 1, text: '长文深度指南' },
    { type: 'paragraph', text: '导言：本文系统剖析 WebView 与解析引擎的融合设计。' },
    { type: 'heading', level: 2, text: '第一章：抓取瀑布流' },
    { type: 'paragraph', text: chunk },
    { type: 'heading', level: 2, text: '第二章：布局标注桥接' },
    { type: 'paragraph', text: chunk },
    { type: 'heading', level: 2, text: '第三章：离线图片与同步' },
    { type: 'paragraph', text: chunk },
  ];
  const chapters = splitWebBlocksIntoChapters('book-long', '长文深度指南', longBlocks);
  assert.equal(chapters.length, 4);
  assert.equal(chapters[0].title, '长文深度指南');
  assert.equal(chapters[1].title, '第一章：抓取瀑布流');
  assert.equal(chapters[2].title, '第二章：布局标注桥接');
  assert.equal(chapters[3].title, '第三章：离线图片与同步');
  assert.equal(chapters[3].id, 'book-long:3');
});

test('resolveImageUrl and imageIdentityKey filter placeholders and deduplicate size variants', () => {
  assert.equal(resolveImageUrl('data:image/gif;base64,R0lGODlhAQABAIAAAA==', 'https://a.com/p'), null);
  assert.equal(resolveImageUrl('/images/1x1.png', 'https://a.com/p'), null);
  assert.equal(resolveImageUrl('/photos/hero.jpg', 'https://a.com/blog/post'), 'https://a.com/photos/hero.jpg');
  assert.equal(
    imageIdentityKey('https://cdn.a.com/photo-123456-large.webp'),
    imageIdentityKey('https://cdn.a.com/photo-123456-800x600.jpg'),
  );
});

test('web proxy SSRF guard blocks loopback, private ranges, CGNAT, and IPv6 locals', () => {
  for (const blocked of [
    'localhost',
    '127.0.0.1',
    '10.0.0.5',
    '172.16.0.1',
    '192.168.1.10',
    '169.254.169.254',
    '100.64.0.2',
    '::1',
    '[::1]',
    'fc00::1',
    'fe80::1',
    'printer.local',
    'metadata.internal',
  ]) {
    assert.equal(isBlockedWebPageHost(blocked), true, `expected ${blocked} to be blocked`);
  }
  assert.equal(isBlockedWebPageHost('example.com'), false);
  assert.equal(isBlockedWebPageHost('mp.weixin.qq.com'), false);
});

test('shared native WebView collector and element picker JS compile cleanly', () => {
  const collectorPath = path.resolve(process.cwd(), 'src-tauri/src/web_snapshot_collector.js');
  const pickerPath = path.resolve(process.cwd(), 'src-tauri/src/web_element_picker.js');
  const collectorSrc = fs.readFileSync(collectorPath, 'utf8');
  const pickerSrc = fs.readFileSync(pickerPath, 'utf8');

  const collectorFn = new Function(`return ${collectorSrc}`)();
  const pickerFn = new Function(`return ${pickerSrc}`)();
  assert.equal(typeof collectorFn, 'function');
  assert.equal(typeof pickerFn, 'function');
  assert.ok(collectorSrc.includes('shadowRoot'));
  assert.ok(collectorSrc.includes('data-plip-fixed'));
  assert.ok(collectorSrc.includes('data-plip-picked'));
  assert.ok(pickerSrc.includes('__plipPickedElement'));
});
