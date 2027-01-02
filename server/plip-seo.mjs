// Crawl, structured data (JSON-LD), and LLM discovery documents (llms.txt / llms-full.txt)
// for Plip's public website and control server.

import { SITE_LOCALES, siteCopy } from './plip-site-i18n.mjs';

export const REPOSITORY_URL = 'https://github.com/pskishere/plip';
export const COMMUNITY_PLUGINS_REPOSITORY_URL = 'https://github.com/pskishere/plip-community-plugins';
export const OFFICIAL_X_URL = 'https://x.com/ycheungc';
export const OFFICIAL_X_HANDLE = '@ycheungc';
export const DEFAULT_APP_VERSION = '1.0.2';
export const PRIVACY_UPDATED_DATE = '2026-12-28';
export const TESTFLIGHT_URL = 'https://testflight.apple.com/join/ZxvZvK7W';

const AI_AND_SEARCH_CRAWLERS = [
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'Claude-SearchBot',
  'Claude-User',
  'Claude-Web',
  'anthropic-ai',
  'PerplexityBot',
  'Perplexity-User',
  'Googlebot',
  'Google-Extended',
  'Applebot',
  'Applebot-Extended',
  'Bingbot',
  'DuckAssistBot',
  'YouBot',
  'MistralAI-User',
  'Meta-ExternalAgent',
  'Amazonbot',
];

const PLATFORM_LABELS = {
  macos: 'macOS',
  windows: 'Windows',
  linux: 'Linux',
  ios: 'iOS',
  android: 'Android',
  android_eink: 'Android E-Ink',
  web: 'Web',
};

function xmlEscape(value) {
  return String(value).replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[ch]
  ));
}

function isoDate(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Serialize a JSON-LD object for safe embedding inside `<script type="application/ld+json">`.
 * Escapes `<`, `>`, and Unicode line separators so `</script>` or HTML comments can never break out.
 */
export function serializeJsonLd(data) {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function buildRobotsTxt(origin) {
  const base = origin.replace(/\/+$/, '');
  const crawlerAgents = AI_AND_SEARCH_CRAWLERS.map(agent => `User-agent: ${agent}`).join('\n');
  const disallowLines = [
    'Disallow: /admin',
    'Disallow: /admin/',
    'Disallow: /api/',
    'Disallow: /app/api/',
    'Disallow: /yt-embed',
    'Disallow: /healthz',
  ];
  return [
    '# Plip Crawler & AI Search Policy',
    `# LLMs.txt: ${base}/llms.txt`,
    `# LLMs-Full: ${base}/llms-full.txt`,
    '',
    'User-agent: *',
    'Allow: /',
    ...disallowLines,
    '',
    '# Explicitly allow major search engines and AI citation crawlers',
    crawlerAgents,
    'Allow: /',
    ...disallowLines,
    '',
    `Sitemap: ${base}/sitemap.xml`,
    '',
  ].join('\n');
}

export function buildSitemapXml(origin, latest = null) {
  const base = origin.replace(/\/+$/, '');
  const releaseDate = isoDate(latest?.pub_date);
  const alternates = [
    ...SITE_LOCALES.map(item => ({
      hreflang: item.hreflang,
      href: `${base}/?lang=${item.code}`,
    })),
    { hreflang: 'x-default', href: `${base}/` },
  ];

  const alternateXml = alternates
    .map(item => `    <xhtml:link rel="alternate" hreflang="${xmlEscape(item.hreflang)}" href="${xmlEscape(item.href)}"/>`)
    .join('\n');

  const localeImages = locale => {
    const copy = siteCopy(locale);
    return [
      { loc: `${base}${copy.librarySrc}`, title: copy.title, caption: copy.libraryAlt },
      { loc: `${base}${copy.mobileSrc}`, title: copy.title, caption: copy.mobileAlt },
      ...copy.previews.map(item => ({
        loc: `${base}${item.src}`,
        title: `Plip — ${item.title}`,
        caption: item.alt,
      })),
    ];
  };

  const urlEntry = ({ loc, lastmod, changefreq, priority, includeAlternates = false, images = [] }) => {
    const lines = [
      '  <url>',
      `    <loc>${xmlEscape(loc)}</loc>`,
    ];
    if (lastmod) lines.push(`    <lastmod>${xmlEscape(lastmod)}</lastmod>`);
    if (changefreq) lines.push(`    <changefreq>${xmlEscape(changefreq)}</changefreq>`);
    if (priority) lines.push(`    <priority>${xmlEscape(priority)}</priority>`);
    if (includeAlternates) lines.push(alternateXml);
    for (const img of images) {
      lines.push(
        '    <image:image>',
        `      <image:loc>${xmlEscape(img.loc)}</image:loc>`,
        ...(img.title ? [`      <image:title>${xmlEscape(img.title)}</image:title>`] : []),
        ...(img.caption ? [`      <image:caption>${xmlEscape(img.caption)}</image:caption>`] : []),
        '    </image:image>',
      );
    }
    lines.push('  </url>');
    return lines.join('\n');
  };

  const entries = [
    urlEntry({
      loc: `${base}/`,
      lastmod: releaseDate,
      changefreq: 'weekly',
      priority: '1.0',
      includeAlternates: true,
      images: localeImages('zh-CN'),
    }),
    ...SITE_LOCALES.map(item => urlEntry({
      loc: `${base}/?lang=${item.code}`,
      lastmod: releaseDate,
      changefreq: 'weekly',
      priority: '0.9',
      includeAlternates: true,
      images: localeImages(item.code),
    })),
    urlEntry({
      loc: `${base}/app/`,
      lastmod: releaseDate,
      changefreq: 'weekly',
      priority: '0.9',
      images: [{
        loc: `${base}/plip-library-en.webp`,
        title: 'Plip Web Reader (PWA)',
        caption: 'Plip local-first browser reader interface',
      }],
    }),
    urlEntry({
      loc: `${base}/plugins/`,
      lastmod: releaseDate,
      changefreq: 'weekly',
      priority: '0.8',
      images: [{
        loc: `${base}/plip-plugins.webp`,
        title: 'Plip Plugins Directory',
        caption: 'Plip modular .plipx plugin management interface',
      }],
    }),
    urlEntry({ loc: `${base}/plugins/docs/`, changefreq: 'weekly', priority: '0.8' }),
    urlEntry({ loc: `${base}/plugins/docs/manifest-and-security/`, changefreq: 'monthly', priority: '0.7' }),
    urlEntry({ loc: `${base}/plugins/docs/source-plugins/`, changefreq: 'monthly', priority: '0.7' }),
    urlEntry({ loc: `${base}/plugins/docs/testing-and-publishing/`, changefreq: 'monthly', priority: '0.7' }),
    urlEntry({ loc: `${base}/privacy`, lastmod: PRIVACY_UPDATED_DATE, changefreq: 'monthly', priority: '0.5' }),
    urlEntry({ loc: `${base}/llms.txt`, lastmod: releaseDate, changefreq: 'weekly', priority: '0.6' }),
    urlEntry({ loc: `${base}/llms-full.txt`, lastmod: releaseDate, changefreq: 'weekly', priority: '0.6' }),
  ];

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">',
    ...entries,
    '</urlset>',
    '',
  ].join('\n');
}

export function buildLlmsTxt(origin, latest = null) {
  const base = origin.replace(/\/+$/, '');
  const version = latest?.version || DEFAULT_APP_VERSION;
  const releaseDate = isoDate(latest?.pub_date);
  const versionLine = releaseDate
    ? `Current release: v${version} (${releaseDate}).`
    : `Current version: v${version}.`;

  return [
    '# Plip',
    '',
    '> Plip is a free, local-first reader for ebooks, PDFs, comics, web articles, and audio/video media across macOS (Apple Silicon), Windows, Linux, iOS, Android, Android E-Ink, and Web (PWA), plus a companion Chrome Extension (Plip Reader). It combines calm typography, PDF margin cropping and OCR, offline and AI bilingual translation, color-coded notes, library-wide AI Q&A with citations, offline TTS audiobooks, sandboxed `.plipx` plugins, and optional user-owned WebDAV sync — with no account required.',
    '',
    `${versionLine} Libraries are stored locally on the user's device by default. Optional sync uses the user's own WebDAV cloud storage (with optional LAN peer acceleration), and Private Shelf books remain strictly on-device and isolated from sync, AI indexing, web access, and external plugins.`,
    '',
    '- Supported formats: EPUB, PDF, MOBI/AZW3, FB2, DjVu, TXT, Markdown, HTML, DOCX/DOC/RTF/ODT, CBZ/CBR/CB7/CBT comics, local audio/video (MP3, M4A, WAV, FLAC, OGG, OPUS, AAC, MP4, WebM, MOV, MKV), and web articles.',
    '- Translation & language study: 10 target languages (including Classical-to-modern Chinese) via offline Bergamot Translator, native local models (`llama.cpp`), encrypted desktop live-translation offload, or BYO AI models, plus translated/bilingual EPUB export, offline Chinese Pinyin, offline English phonics breakdowns (syllables, stress, silent letters, letter-sound rules), built-in & MDict/plugin dictionaries, grammar breakdowns, and spaced-repetition vocabulary review.',
    '- AI & Privacy: Single-book chat, on-demand library Knowledge Base Q&A, optional web search & webpage reading (`[1]` book and `[W1]` web citations, keyless multi-source default + optional BYOK/native search), and capability-bridged `.plipx` plugin actions (book search/import, dictionaries, note export), with Markdown/Mermaid diagrams, local hybrid search (SQLite FTS5 + local/Ollama vector embeddings) in native apps, BYO API keys (OpenAI, Claude, Gemini, DeepSeek, Qwen, GLM, Kimi, MiniMax, Mistral) or local Ollama.',
    '- Audio & Video: Online neural TTS and native offline TTS (`sherpa-onnx`, ZipVoice voice cloning, downloadable offline audiobook packs) with live highlight tracking and listen-while-translating; interactive subtitles, Picture-in-Picture, A-B loops, and local desktop transcription.',
    '- Plugins & E-Ink: Toggleable built-in modules (`plip.notes`, `plip.ai`) plus sandboxed, Ed25519-signed `.plipx` external source plugins for book sources, media sources, dictionaries, and note exporters (statically omitted from App Store builds); dedicated lightweight Android E-Ink APK with monochrome zero-motion mode.',
    '- Positioning: A free, zero-account, local-first alternative for readers comparing Apple Books, Kindle, Calibre, KOReader, or Readwise Reader who want modern typography, offline bilingual translation, PDF OCR, local AI citations, and user-owned WebDAV sync.',
    '',
    '## Core Pages',
    '',
    `- [Plip Homepage](${base}/): Official website with platform downloads (including Android E-Ink), interface previews, capabilities overview, and FAQ.`,
    `- [Plip Web Reader](${base}/app/): Browser-based PWA reader with local IndexedDB library, offline support, bilingual translation, notes, AI, and WebDAV sync.`,
    `- [Official Plugin Directory](${base}/plugins/): Official catalog of modular first-party .plipx packages (plip.ai, plip.notes), official registry.json feed, and featured community plugin sources.`,
    `- [Plugin Development Docs](${base}/plugins/docs/): In-site developer documentation covering quickstart, manifest and security model, source plugin RPC contracts, and signing/publishing.`,
    `- [Plugin Manifest & Security Docs](${base}/plugins/docs/manifest-and-security/): In-site specification for manifest.json validation, declarative auth/settings, sandbox boundaries, and Private Shelf isolation.`,
    `- [Source Plugin API Docs](${base}/plugins/docs/source-plugins/): In-site reference for Web Worker sandbox runtime and book/media/dictionary/export RPC contracts.`,
    `- [Plugin Testing & Publishing Docs](${base}/plugins/docs/testing-and-publishing/): In-site guide for deterministic .plipx packaging, Ed25519 signing, and registry.json hosting.`,
    `- [Privacy Policy](${base}/privacy): Local-first storage policy, user-owned WebDAV cloud sync scope, Private Shelf isolation, deletion propagation, and contact information.`,
    `- [Complete Technical Factsheet](${base}/llms-full.txt): Detailed Markdown reference covering quick facts, comparisons, architecture, format matrix, OCR, translation engines, TTS/media, AI/RAG/Ollama, sync, backups, .plipx security, and FAQ.`,
    '',
    '## Documentation & Repository',
    '',
    `- [GitHub Repository](${REPOSITORY_URL}): Source code, issue tracker, and build instructions.`,
    `- [README (English)](${REPOSITORY_URL}/blob/main/README.md): Project overview, core capabilities, screenshots, quick start, and credits.`,
    `- [README (Simplified Chinese)](${REPOSITORY_URL}/blob/main/README.zh-CN.md): Simplified Chinese overview, features, quick start, and development commands.`,
    `- [Frequently Asked Questions](${REPOSITORY_URL}/blob/main/docs/faq.md): Grounded answers on local-first privacy, supported formats, platforms, offline translation/OCR/TTS, AI & Ollama, .plipx plugins, and local backups.`,
    `- [Plugin Development Guide (English)](${REPOSITORY_URL}/blob/main/docs/plugin-development/README.en.md): English quickstart and architecture guide for third-party .plipx external source plugins.`,
    `- [Plugin Development Guide (Chinese)](${REPOSITORY_URL}/blob/main/docs/plugin-development/README.md): Detailed Chinese guide for third-party .plipx external source plugins.`,
    `- [Domestic Mirror & Network-Aware Download Guide](${REPOSITORY_URL}/blob/main/docs/domestic-mirror.md): Automatic China/global mirror routing, SHA-256 verification, and HTTP Range resumable downloads.`,
    `- [Plugin Manifest & Security Model](${REPOSITORY_URL}/blob/main/docs/plugin-development/manifest-and-security.md): Manifest validation rules, declarative auth/settings, capability boundaries, Private Shelf isolation, and sandbox limits.`,
    `- [Source Plugin API Reference](${REPOSITORY_URL}/blob/main/docs/plugin-development/source-plugins.md): Web Worker sandbox runtime and contracts for book sources, media sources, dictionaries, and note exporters.`,
    `- [Plugin Testing, Signing & Publishing](${REPOSITORY_URL}/blob/main/docs/plugin-development/testing-and-publishing.md): Deterministic .plipx packaging, Ed25519 signing, and static registry.json distribution.`,
    '',
    '## Releases & Platforms',
    '',
    `- [GitHub Releases](${REPOSITORY_URL}/releases/latest): Official installers and release notes for macOS (Apple Silicon), Windows, Linux, Android, and Android E-Ink.`,
    `- [iOS TestFlight Beta](${TESTFLIGHT_URL}): Public iOS beta channel.`,
    `- [Official X / Twitter (@ycheungc)](${OFFICIAL_X_URL}): Product updates and announcements.`,
    '',
    '## Optional',
    '',
    `- [Homepage (English)](${base}/?lang=en): English landing page.`,
    `- [Homepage (Simplified Chinese)](${base}/?lang=zh-CN): Simplified Chinese landing page.`,
    `- [Homepage (Traditional Chinese)](${base}/?lang=zh-TW): Traditional Chinese landing page.`,
    `- [Homepage (Japanese)](${base}/?lang=ja): Japanese landing page.`,
    `- [Plugin Registry JSON](${base}/plugins/registry.json): Machine-readable index of official .plipx plugins.`,
    `- [Community Plugin Source](${COMMUNITY_PLUGINS_REPOSITORY_URL}): Independent community .plipx source plugins (\`github:pskishere/plip-community-plugins\`, including \`plip.youtube\` and \`plip.zlib\`).`,
    '',
  ].join('\n');
}

export function buildLlmsFullTxt(origin, latest = null) {
  const base = origin.replace(/\/+$/, '');
  const version = latest?.version || DEFAULT_APP_VERSION;
  const releaseDate = isoDate(latest?.pub_date);
  const downloadEntries = Object.entries(latest?.downloads ?? {})
    .map(([platform, href]) => `- ${PLATFORM_LABELS[platform] ?? platform}: ${href}`);

  const releaseLines = [
    `- **Latest Version**: v${version}${releaseDate ? ` (published ${releaseDate})` : ''}`,
    `- **Official Website**: ${base}/`,
    `- **Web Reader (PWA)**: ${base}/app/`,
    `- **Official Plugin Directory**: ${base}/plugins/`,
    `- **Plugin Development Docs**: ${base}/plugins/docs/`,
    `- **Community Plugin Source**: ${COMMUNITY_PLUGINS_REPOSITORY_URL} (\`github:pskishere/plip-community-plugins\`)`,
    `- **Privacy Policy**: ${base}/privacy`,
    `- **GitHub Repository**: ${REPOSITORY_URL}`,
    `- **GitHub Releases**: ${REPOSITORY_URL}/releases/latest`,
    `- **iOS Beta (TestFlight)**: ${TESTFLIGHT_URL}`,
    `- **Official X / Twitter**: ${OFFICIAL_X_URL} (${OFFICIAL_X_HANDLE})`,
  ];
  if (downloadEntries.length > 0) {
    releaseLines.push('', '### Published Direct Downloads', '', ...downloadEntries);
  }
  if (latest?.notes && latest.notes.trim()) {
    releaseLines.push('', '### Latest Release Notes', '', latest.notes.trim());
  }

  return [
    '# Plip — Complete Technical Factsheet',
    '',
    '> Plip is a free, local-first, cross-platform reader for ebooks, PDFs, comics, web articles, and audio/video media. It requires no account, keeps user libraries on-device by default, and supports offline and AI bilingual translation, color-coded notes, library-wide AI Q&A with citations, offline TTS audiobooks, sandboxed `.plipx` plugins, dedicated Android E-Ink support, and user-owned WebDAV sync.',
    '',
    '## Quick Facts',
    '',
    '| Attribute | Value |',
    '| :--- | :--- |',
    '| **Category** | Local-first ebook, PDF, comic, web article & media reader |',
    '| **Pricing** | Free (no subscription, no ads, no third-party tracking) |',
    '| **Account Required** | No (works fully offline out of the box) |',
    `| **Current Release** | v${version}${releaseDate ? ` (${releaseDate})` : ''} |`,
    '| **Platforms** | macOS (Apple Silicon), Windows, Linux, iOS (TestFlight / App Store), Android, Android E-Ink, Web (PWA) + Plip Reader Chrome Extension (MV3) |',
    '| **Storage & Sync** | Local-first (SQLite/filesystem in native apps, IndexedDB in Web); optional user-owned WebDAV sync + LAN peer acceleration; portable ZIP backups (`plip-backup-v1`) |',
    '| **Translation** | 10 target languages (including Classical-to-modern Chinese) via offline Bergamot (MPL-2.0), local `llama.cpp`, encrypted desktop offload, or BYO AI; bilingual EPUB export |',
    '| **Language Study** | Offline Chinese Pinyin, offline English phonics breakdowns (syllables, stress, silent letters, rules), built-in & MDict/plugin dictionaries, grammar analysis, spaced-repetition vocabulary |',
    '| **PDF & OCR** | Original fixed layout, auto margin crop, reflow, offline Apple Vision OCR (macOS/iOS), AI vision-model OCR (all platforms) |',
    '| **AI & RAG** | Single-book chat, on-demand library Q&A (`[1]` citations), optional keyless/BYOK web search (`[W1]` citations), SQLite FTS5 + vector hybrid search, BYO APIs & local Ollama |',
    '| **Extensibility** | Toggleable official modules (`plip.ai`, `plip.notes`) + sandboxed Web Worker `.plipx` external plugins (SHA-256 + Ed25519 verified; omitted in App Store builds) |',
    '',
    '## 1. Identity, Release & Links',
    '',
    ...releaseLines,
    '',
    '## 2. Pricing, Account & Privacy Model',
    '',
    '- **Cost & Account**: Free to use, local-first, and requires no account registration to import, read, annotate, translate offline, or back up books.',
    '- **Device-Local Storage**: Imported books, reading progress, bookmarks, highlights/notes, translations, desktop tasks, AI conversations, preferences, and downloaded offline voice/translation models stay on the user\'s device by default.',
    '- **Zero Ads or Tracking**: Plip includes no third-party advertising SDKs, performs no cross-app tracking, and never sells or shares personal data.',
    '- **Optional Online Services**: Only activated when explicitly enabled or triggered by the user (user-owned WebDAV sync, optional Sign in with Apple, user-configured AI APIs or local Ollama, and optional online neural TTS).',
    '- **Privacy Contact**: pskishere@gmail.com',
    '',
    '## 3. Architecture & Companion Extension',
    '',
    '- **UI & Web Reader (PWA)**: Built with React 19, TypeScript, Vite, and Tailwind CSS. Served as an installable offline-capable PWA at `/app/` storing user data locally in IndexedDB.',
    '- **Native Desktop & Mobile Clients**: Built with Tauri v2 and Rust for macOS (Apple Silicon), Windows, Linux, iOS, Android, and a dedicated lightweight **Android E-Ink** APK (monochrome zero-motion mode enabled by default, universal 64/32-bit without heavy local model runtimes). Native clients add local SQLite/filesystem storage, Rust AES-256-GCM encrypted credential storage, local hybrid search (FTS5 + local/Ollama vector embeddings), Wi-Fi book transfer, Private Shelf, native local `llama.cpp` translation, and `sherpa-onnx` offline narration/transcription.',
    '- **Companion Chrome Extension (`Plip Reader`)**: Manifest V3 browser extension (in `chrome-extension/`) that turns any webpage into a calm Plip reading view with paper textures, interactive article-area region picker, offline Bergamot & BYO AI/Ollama bilingual translation, offline Chinese Pinyin and English phonics annotations, browser read-aloud TTS, highlights/notes, reading history, and Markdown export — running locally with no account required.',
    '- **Control Server Role**: The optional server (`plip-control`) hosts the landing page, Web Reader static bundle, release/auto-update metadata, optional Sign in with Apple, lightweight device signaling, and stateless CORS pass-through proxies for the Web Reader (WebDAV, webpage/web-search fetch, plugin HTTPS requests, model relay, online TTS). Plip servers do not store, log, or retain user libraries, WebDAV credentials, search keys, or AI conversations.',
    '',
    '## 4. Platform Support Matrix',
    '',
    '| Platform | Distribution | Offline Reading & Notes | Offline OCR | Local Models (`llama.cpp` / `sherpa-onnx`) | WebDAV Sync | External `.plipx` Plugins |',
    '| :--- | :--- | :---: | :--- | :--- | :---: | :--- |',
    '| **macOS (Apple Silicon)** | Standalone DMG / App Store build | Yes | Offline Apple Vision + AI Vision | Yes (native `llama.cpp`, `sherpa-onnx` TTS & ASR; App Store build uses native `AVFoundation` audio decoding) | Direct | Yes (omitted in App Store builds) |',
    '| **Windows** | Desktop installer | Yes | AI Vision OCR | Yes (native `llama.cpp`, `sherpa-onnx` TTS & ASR) | Direct | Yes |',
    '| **Linux** | Desktop package | Yes | AI Vision OCR | Yes (native `llama.cpp`, `sherpa-onnx` TTS & ASR) | Direct | Yes |',
    '| **iOS** | TestFlight / App Store build | Yes | Offline Apple Vision + AI Vision | Native offline TTS / local models | Direct | Non-App-Store builds only |',
    '| **Android** | Direct APK + in-app updates | Yes | AI Vision OCR | Native offline TTS / local models | Direct | Yes (sideload APK) |',
    '| **Android E-Ink** | Lightweight dedicated APK (monochrome zero-motion default, 64/32-bit) | Yes | AI Vision OCR | Lightweight build (omits heavy local model runtimes; supports online/offload) | Direct | Yes (sideload APK) |',
    '| **Web (PWA)** | Browser (`/app/`) | Yes (IndexedDB) | AI Vision OCR | Offline Bergamot WASM translation | Direct or stateless CORS proxy | Yes (Web Worker for `"web"` plugins) |',
    '| **Chrome Extension (`Plip Reader`)** | Manifest V3 extension | Yes (webpage overlay & local notes) | N/A (live DOM/article extraction) | Offline Bergamot WASM translation + browser TTS | Local browser storage | N/A (built-in reader tools) |',
    '',
    '## 5. Supported Formats & Library Management',
    '',
    '- **Ebooks**: EPUB (`.epub`, `.kepub`), MOBI / Kindle (`.mobi`, `.azw`, `.azw3`, `.kf8`, `.prc`, `.kfx`, `.azw4`), FictionBook (`.fb2`, `.fbz`, `.fb2.zip`), DjVu (`.djvu`, `.djv`), plus legacy formats (`chm`, `htmlz`, `lit`, `lrf`, `pdb`, `pml`/`pmlz`, `rb`, `snb`, `tcr`, `txtz`).',
    '- **Documents**: PDF (`.pdf`), Plain Text (`.txt`), Markdown (`.md`, `.markdown`), HTML/XHTML (`.html`, `.htm`, `.xhtml`), Word (`.docx`, `.doc`), RTF (`.rtf`), OpenDocument Text (`.odt`).',
    '- **Comics & Manga**: CBZ (`.cbz`, `.zip`), CBR (`.cbr`), CB7 (`.cb7`), CBT (`.cbt`), CBC (`.cbc`) with right-to-left (RTL) manga spreads and vertical webtoon scrolling.',
    '- **Audio & Video**: MP3, M4A, WAV, FLAC, OGG, OPUS, AAC, MP4, M4V, WebM, MOV, MKV, AVI, with interactive subtitle support.',
    '- **Web Articles**: Extracts clean reading views (`defuddle`), with toggleable live web mode in native apps.',
    '- **Library Organization**: Custom shelves/collections, full-text search, Wi-Fi transfer in native apps, and Private Shelf in native apps.',
    '',
    '## 6. Reading, Typography, PDF & OCR',
    '',
    '- **Layouts**: Single-page pagination, two-page spreads, and vertical scrolling.',
    '- **Typography**: Built-in paper textures, custom user fonts, configurable margins/line-height, and instant Simplified/Traditional Chinese conversion (`opencc-js`).',
    '- **PDF Engine**: Original fixed-layout rendering (`pdfjs-dist`), automatic margin cropping, text reflow mode, and scanned PDF OCR — using offline Apple Vision OCR on macOS and iOS, and AI vision-model OCR across all platforms.',
    '',
    '## 7. Translation & Language Study',
    '',
    '- **10 Target Languages**: Simplified Chinese (`zh-CN`), Traditional Chinese (`zh-TW`), Classical-to-modern Simplified Chinese (`zh-CN-baihua`), Classical-to-modern Traditional Chinese (`zh-TW-baihua`), English (`en`), Japanese (`ja`), Korean (`ko`), French (`fr`), Spanish (`es`), and German (`de`).',
    '- **Translation Engines**:',
    '  - Lightweight offline translation via **Bergamot Translator** (Mozilla Public License 2.0, runs on-device including WebAssembly).',
    '  - High-accuracy native local models via **`llama.cpp`** on native clients.',
    '  - Encrypted desktop live-translation offload (allowing another signed-in device to offload translation to the user\'s desktop).',
    '  - User-configured AI models with full-book translation packs and bilingual/translated EPUB export.',
    '- **Language Study**: Side-by-side or inline translation views, offline Chinese Pinyin annotations (`pinyin-pro`), offline English phonics breakdowns (syllable division, primary/secondary stress, silent letters, and grapheme-phoneme rules), built-in and MDict dictionaries, external dictionary plugins, word/phrase glosses, grammar breakdowns, and spaced-repetition vocabulary cards.',
    '',
    '## 8. Notes, TTS Audiobooks & Media Study',
    '',
    '- **Notes & Highlights**: Color-coded highlights, thought cards, full-text note filtering, one-click jump to the original passage, Markdown export, and custom note export-target plugins.',
    '- **TTS & Offline Audiobooks**: Online neural voices plus native offline local TTS powered by **`sherpa-onnx`**, including ZipVoice voice cloning and downloadable offline audiobook packs. Supports synchronized highlight tracking and listen-while-translating.',
    '- **Audio & Video Learning**: Interactive transcripts/subtitles, Picture-in-Picture (PiP), A-B loop repetition, background playback, and local desktop speech-to-text transcription via `sherpa-onnx`.',
    '',
    '## 9. AI Assistant, Knowledge Base & Ollama',
    '',
    '- **Capabilities**: Single-book companion chat, on-demand cross-library Knowledge Base Q&A across non-private books, optional web search & readable webpage fetching (zero-config multi-source default + optional Model Native Search or BYOK Tavily / Bocha / Zhipu / Perplexity / Brave / Exa / Serper / SearXNG), and capability-bridged actions across enabled `.plipx` source plugins (book catalog search/import, dictionary lookup, note export) in non-App-Store builds.',
    '- **Verifiable Output**: Every answer separates local book citations (`[1]`, with one-click jumps to the cited passage) from web source citations (`[W1]`, with verified external links and source cards), plus rich Markdown and Mermaid diagram rendering.',
    '- **Local Retrieval (RAG)**: Native apps use local hybrid retrieval combining SQLite **FTS5** full-text search and **vector** similarity search (supporting native local embedding models as well as local Ollama or remote embedding APIs).',
    '- **Model Providers**: Bring-your-own API keys for OpenAI, Claude, Gemini, DeepSeek, Qwen, GLM, MiniMax, Kimi, Mistral, custom OpenAI-compatible endpoints, or fully local **Ollama** (supporting both chat and local Ollama embeddings).',
    '',
    '## 10. Private Shelf Isolation',
    '',
    '- Books placed in **Private Shelf** (native apps) are strictly isolated on-device.',
    '- Private books are never uploaded to WebDAV cloud sync, never indexed into the cross-library AI Knowledge Base, never permitted to trigger AI web search/fetch, and isolated from external plugins.',
    '- Local backups exclude private books unless the user explicitly opts in.',
    '',
    '## 11. WebDAV Cloud Sync, LAN Acceleration & Local Backup',
    '',
    '- **User-Owned WebDAV Sync**: Optional multi-device sync writes only to the user\'s own WebDAV server directory. Syncs non-private books (including original PDFs), reading progress, bookmarks, highlights/notes, translations, desktop tasks, and AI conversations.',
    '- **Connection Path**: Native desktop and mobile apps connect directly to the user\'s WebDAV server; the Web Reader uses a stateless pass-through proxy (`/app/api/webdav`) only when browser CORS blocks direct access.',
    '- **Deletion Propagation**: Deleting synced books, bookmarks, notes, translations, tasks, or AI conversations on one connected device propagates to other synced devices. Disconnecting sync stops synchronization on that device without deleting files already stored in WebDAV.',
    '- **LAN Peer Acceleration**: Optional local-network peer transfer speeds up large book/asset sync between devices on the same LAN.',
    '- **Full Local Backup**: Export and restore complete local ZIP archives (`plip-backup-v1`) including books, annotations, bookmarks, collections, preferences, and custom fonts.',
    '',
    '## 12. Modular `.plipx` Plugin System',
    '',
    '- **Built-in Feature Modules**: Official `plip.notes` and `plip.ai` modules can be toggled on or off independently.',
    '- **External `.plipx` Source Plugins**: Open archive format containing `manifest.json`, a single CommonJS `index.js`, and an optional monochrome `icon.svg`. Zero build dependencies required for third-party developers.',
    '- **4 Supported External Capabilities**:',
    '  1. Book sources (`book-search`, `book-download`)',
    '  2. Media sources (`media-resolve`, `media-collection`, `media-subtitles`)',
    '  3. External dictionaries (`dictionary-lookup`)',
    '  4. Note export targets (`export-target`)',
    '- **Security & Distribution**: Official directory publishes first-party modular packages (`plip.ai`, `plip.notes`), while third-party `.plipx` source plugins live in independent decentralized `registry.json` feeds (`github:<owner>/<repo>` or static HTTPS URLs). Plugins execute inside a sandboxed Web Worker with explicit domain allowlists, declarative `settings` and `auth` UI hosted by Plip, Rust AES-256-GCM encrypted credential storage on native clients, **Ed25519** signature verification, and Private Shelf hard isolation. App Store builds statically strip all external `.plipx` plugin loading code and third-party media downloader sidecars at compile/package time.',
    '',
    '## 13. Use Cases & Comparison (When to Choose Plip)',
    '',
    'Plip is best suited for readers who want one local-first workspace across desktop, mobile, Android E-Ink, and browser without mandatory cloud accounts or subscriptions:',
    '',
    '- **Compared to Apple Books / Kindle**: Plip requires no store account or vendor cloud, supports 20+ open ebook/document/comic/media formats natively, syncs through user-owned WebDAV across macOS, Windows, Linux, iOS, Android, Android E-Ink, and Web, and adds bilingual translation, PDF OCR, and BYO/Ollama AI Q&A.',
    '- **Compared to Calibre**: Calibre excels at desktop library cataloging and bulk format conversion; Plip focuses on modern, distraction-free daily reading across desktop, mobile, E-Ink, and browser with inline offline/AI translation, PDF margin crop/OCR, voice cloning TTS, and cited library AI Q&A (and desktop Plip can still invoke local Calibre for legacy format conversion).',
    '- **Compared to KOReader**: KOReader is a dedicated e-reader firmware/Android app; Plip pairs a lightweight Android E-Ink build with matching native macOS/Windows/Linux/iOS/Web apps, unified WebDAV sync, offline/AI bilingual translation, media transcript study, and local RAG AI Q&A.',
    '- **Compared to Readwise Reader / cloud read-it-later apps**: Plip is free, local-first, and stores books/highlights/PDFs on your device or your own WebDAV cloud with zero subscription lock-in, full ZIP/Markdown/EPUB export, and Private Shelf isolation.',
    '',
    '## 14. Frequently Asked Questions',
    '',
    '### Does Plip require an account or upload my books to a cloud server?',
    'No. Plip is local-first and works without an account. Books, highlights, notes, translations, and AI conversations stay on your device by default. Cloud sync is strictly optional and writes only to your own WebDAV storage — Plip servers never store or back up your library.',
    '',
    '### Which ebook, document, comic, and media formats does Plip support?',
    'Plip supports EPUB, PDF, MOBI/AZW3, FB2, DjVu, TXT, Markdown, HTML, DOCX/DOC/RTF/ODT, CBZ/CBR/CB7/CBT comics, local audio/video files, and extracted web articles. PDFs support margin auto-crop, reflow, offline Apple Vision OCR on macOS/iOS, and AI vision-model OCR on all platforms.',
    '',
    '### How do offline translation, AI translation, and language study work?',
    'Plip translates across 10 target languages (including Classical-to-modern Chinese) in side-by-side or inline views using offline Bergamot Translator, native local `llama.cpp` models, encrypted desktop live-translation offload, or BYO AI models, with full-book EPUB export. Study tools include offline Chinese Pinyin, offline English phonics breakdowns, built-in/MDict/plugin dictionaries, grammar breakdowns, and spaced-repetition vocabulary cards.',
    '',
    '### How do WebDAV cloud sync and Private Shelf protect my privacy?',
    'Optional WebDAV sync connects directly from native apps to your own WebDAV server (with optional LAN peer acceleration and a stateless CORS proxy for the Web Reader). Books in Private Shelf are strictly isolated on-device: they are excluded from cloud sync, cross-library AI Knowledge Base indexing, web access, and external plugins.',
    '',
    '### How do `.plipx` plugins and local AI (Ollama) work?',
    'Built-in AI and Notes modules can be toggled freely, and sandboxed, Ed25519-signed `.plipx` plugins extend book sources, media sources, dictionaries, and note exporters (external plugins are omitted from App Store builds). For AI Q&A and citations, you can connect major API providers or run fully local Ollama with native FTS5 + vector hybrid search.',
    '',
    '### Which platforms does Plip run on?',
    'Plip runs on macOS (Apple Silicon), Windows, Linux, iOS (TestFlight beta), Android (APK), Android E-Ink (dedicated lightweight monochrome APK), and as a browser-based Web Reader PWA at /app/, alongside the Plip Reader Chrome Extension.',
    '',
  ].join('\n');
}

export function buildLandingJsonLd({ origin, canonicalUrl, locale, copy, latest = null }) {
  const base = origin.replace(/\/+$/, '');
  const pageUrl = canonicalUrl || `${base}/`;
  const currentLang = SITE_LOCALES.find(item => item.code === locale) ?? SITE_LOCALES[0];
  const version = latest?.version || DEFAULT_APP_VERSION;
  const downloads = latest?.downloads ?? {};
  const downloadUrl = downloads.macos || Object.values(downloads)[0] || `${REPOSITORY_URL}/releases/latest`;
  const primaryImage = `${base}${copy.librarySrc}`;
  const screenshots = [
    `${base}${copy.librarySrc}`,
    `${base}${copy.mobileSrc}`,
    ...copy.previews.map(item => `${base}${item.src}`),
  ];
  const sameAsLinks = [REPOSITORY_URL, COMMUNITY_PLUGINS_REPOSITORY_URL, OFFICIAL_X_URL];

  const organization = {
    '@type': 'Organization',
    '@id': `${base}/#organization`,
    name: 'Plip',
    url: `${base}/`,
    logo: `${base}/plip-logo.png`,
    sameAs: sameAsLinks,
    contactPoint: {
      '@type': 'ContactPoint',
      email: 'pskishere@gmail.com',
      contactType: 'customer support',
    },
  };

  const website = {
    '@type': 'WebSite',
    '@id': `${base}/#website`,
    url: `${base}/`,
    name: 'Plip',
    alternateName: ['Plip Reader', 'Plip 阅读器'],
    description: copy.description,
    inLanguage: currentLang.hreflang,
    availableLanguage: SITE_LOCALES.map(item => item.hreflang),
    publisher: { '@id': `${base}/#organization` },
  };

  const webpage = {
    '@type': 'WebPage',
    '@id': `${pageUrl}#webpage`,
    url: pageUrl,
    name: copy.title,
    description: copy.description,
    inLanguage: currentLang.hreflang,
    isPartOf: { '@id': `${base}/#website` },
    about: { '@id': `${base}/#software` },
    mainEntity: { '@id': `${base}/#software` },
    ...(latest?.pub_date ? { dateModified: latest.pub_date } : {}),
    primaryImageOfPage: {
      '@type': 'ImageObject',
      url: primaryImage,
      width: 1600,
      height: 1000,
      caption: copy.libraryAlt,
    },
    breadcrumb: {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Plip', item: `${base}/` },
      ],
    },
    speakable: {
      '@type': 'SpeakableSpecification',
      cssSelector: ['.overview-copy', '.site-spec-list', '.site-faq-list'],
    },
  };

  const softwareApp = {
    '@type': 'SoftwareApplication',
    '@id': `${base}/#software`,
    name: 'Plip',
    alternateName: ['Plip Reader', 'Plip 阅读器', 'Plip リーダー'],
    url: pageUrl,
    description: copy.description,
    applicationCategory: ['UtilitiesApplication', 'EducationApplication'],
    applicationSubCategory: 'Local-First Ebook, PDF, Comic & Media Reader',
    operatingSystem: 'macOS, Windows, Linux, iOS, Android, Android E-Ink, Web',
    softwareVersion: version,
    ...(latest?.pub_date ? { datePublished: latest.pub_date, dateModified: latest.pub_date } : {}),
    releaseNotes: latest?.notes?.trim() || `${REPOSITORY_URL}/releases/latest`,
    ...(copy.keywords ? { keywords: copy.keywords } : {}),
    inLanguage: SITE_LOCALES.map(item => item.hreflang),
    isAccessibleForFree: true,
    offers: {
      '@type': 'Offer',
      price: '0',
      priceCurrency: 'USD',
      availability: 'https://schema.org/InStock',
    },
    featureList: copy.capabilities.map(item => `${item.title}: ${item.body}`),
    image: primaryImage,
    screenshot: screenshots,
    sameAs: sameAsLinks,
    downloadUrl,
    installUrl: `${base}/app/`,
    softwareHelp: {
      '@type': 'CreativeWork',
      name: 'Plip Technical Factsheet & Documentation',
      url: `${base}/llms-full.txt`,
    },
    publisher: organization,
  };

  const faqPage = {
    '@type': 'FAQPage',
    '@id': `${pageUrl}#faq`,
    url: pageUrl,
    inLanguage: currentLang.hreflang,
    isPartOf: { '@id': `${base}/#website` },
    mainEntity: copy.faqs.map(item => ({
      '@type': 'Question',
      name: item.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: item.answer,
      },
    })),
  };

  return {
    '@context': 'https://schema.org',
    '@graph': [
      organization,
      website,
      webpage,
      softwareApp,
      faqPage,
    ],
  };
}

export function buildPrivacyJsonLd({ origin }) {
  const base = origin.replace(/\/+$/, '');
  return {
    '@context': 'https://schema.org',
    '@type': 'WebPage',
    '@id': `${base}/privacy#webpage`,
    url: `${base}/privacy`,
    name: 'Plip 隐私政策 / Privacy Policy',
    description: 'Plip local-first privacy policy: device-local storage, optional user-owned WebDAV cloud sync scope, Private Shelf isolation, deletion propagation, and zero third-party tracking.',
    inLanguage: ['zh-Hans', 'en'],
    dateModified: PRIVACY_UPDATED_DATE,
    primaryImageOfPage: {
      '@type': 'ImageObject',
      url: `${base}/plip-library.webp`,
      width: 1600,
      height: 1000,
    },
    breadcrumb: {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Plip', item: `${base}/` },
        { '@type': 'ListItem', position: 2, name: 'Privacy Policy', item: `${base}/privacy` },
      ],
    },
    isPartOf: {
      '@type': 'WebSite',
      '@id': `${base}/#website`,
      name: 'Plip',
      url: `${base}/`,
    },
    publisher: {
      '@type': 'Organization',
      '@id': `${base}/#organization`,
      name: 'Plip',
      url: `${base}/`,
      logo: `${base}/plip-logo.png`,
      sameAs: [REPOSITORY_URL, COMMUNITY_PLUGINS_REPOSITORY_URL, OFFICIAL_X_URL],
    },
  };
}
