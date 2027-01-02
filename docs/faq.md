# Plip FAQ

> **Plip** is a local-first reader for ebooks, PDFs, comics, and audio/video media with offline & AI bilingual translation, PDF OCR, offline TTS/audiobooks, notes, library-wide AI Q&A, WebDAV sync, network-aware mirror downloads, and sandboxed `.plipx` plugins.

**Quick links:** [Website & Downloads](https://plip.ycheung.cn/) · [Web Reader (PWA)](https://plip.ycheung.cn/app/) · [Plugin Directory](https://plip.ycheung.cn/plugins/) · [Privacy Policy](https://plip.ycheung.cn/privacy) · [LLMs.txt](https://plip.ycheung.cn/llms.txt) · [English README](../README.md) · [简体中文 README](../README.zh-CN.md) · [简体中文 FAQ](#zh-cn)

---

## 1. What is Plip and who is it for?

Plip is a cross-platform, **local-first reading and language-study application** built for readers who want full ownership of their library without mandatory cloud accounts or vendor lock-in.

It combines:
- An ebook, PDF, comic, web article, and media reader in one workspace
- Bilingual reading with offline and AI translation, built-in & MDict dictionaries, and spaced-repetition vocabulary cards
- Highlights, thought cards, full-text note filtering, jump-to-passage links, and Markdown notes export
- Offline and online text-to-speech, offline audiobook packs, and interactive audio/video transcripts
- Optional book-level and library-wide AI Q&A with citations (cloud APIs or local Ollama)
- Self-hosted WebDAV sync, LAN acceleration, and decentralized `.plipx` plugins

It is designed for deep readers, researchers, language learners, comic readers, and privacy-conscious users who want desktop, mobile, and web access to their own files.

---

## 2. Does Plip require an account or upload my books to a vendor cloud?

**No.** Plip is local-first and requires no account to start reading.

- **Local by default:** Imported books, PDFs, comics, media files, reading progress, bookmarks, highlights, notes, translations, AI chat history, preferences, and downloaded offline models stay on your device. Plip does not collect or upload your library, includes no third-party advertising SDKs, and performs no cross-app tracking.
- **Optional user-owned WebDAV sync:** If you enable cloud sync, Plip synchronizes non-private books (including original PDFs), progress, bookmarks, notes, translations, desktop tasks, and AI conversations directly to **your own WebDAV server**. Plip's servers do not store, log, or keep copies of your books, WebDAV credentials, or AI chats. (Native apps connect directly to your WebDAV server; the Web Reader uses a stateless pass-through proxy only when browser CORS blocks direct access.)
- **Optional LAN peer acceleration:** Native apps can accelerate sync and offload live translation over your local network using encrypted peer communication.
- **Private Shelf strict isolation:** Books moved to the **Private Shelf** (available in native apps) are excluded from WebDAV cloud sync, excluded from default backups, excluded from library-wide AI indexing/Q&A, and hard-blocked from external `.plipx` plugins (such as external dictionaries and note exporters).

See the full [Privacy Policy](https://plip.ycheung.cn/privacy) for details.

---

## 3. Which ebook, document, comic, and media formats are supported?

| Category | Supported Formats |
| :--- | :--- |
| **Ebooks** | EPUB (`.epub`, `.kepub`), MOBI / AZW / AZW3 / KF8 / PRC, FB2 (`.fb2`, `.fbz`, `.fb2.zip`) |
| **Documents** | PDF (original layout, margin auto-crop, reflow, scanned OCR), DjVu (`.djvu`, `.djv`), TXT, Markdown (`.md`, `.markdown`), HTML (`.html`, `.htm`, `.xhtml`), DOCX, RTF, ODT *(plus optional desktop conversion for `.doc` via Word and legacy formats such as KFX, CHM, LIT, LRF, PDB via local Calibre)* |
| **Comics** | CBZ (`.cbz`, `.zip`), CBR, CB7, CBT — supporting right-to-left (RTL) manga spreads and vertical webtoon scrolling |
| **Audio & Video** | Local audio (`mp3`, `m4a`, `wav`, `flac`, `ogg`, `opus`, `aac`) and local video (`mp4`, `m4v`, `webm`, `mov`, `mkv`, `avi`) with interactive transcripts, Picture-in-Picture, and A–B loops |
| **Web Articles** | URL import with clean reader extraction (and live web view switching in native apps) |

Reading layouts support single-page pagination, two-page spreads, and continuous vertical scrolling, with paper textures, custom fonts, and Simplified/Traditional Chinese conversion.

---

## 4. Which platforms are supported, and how do App Store builds differ?

| Platform | Distribution | Notes |
| :--- | :--- | :--- |
| **macOS (Apple Silicon)** | Standalone DMG via [Website](https://plip.ycheung.cn/) / [GitHub Releases](https://github.com/pskishere/plip/releases/latest), plus App Store build target | Full native capabilities including offline Apple Vision OCR, `llama.cpp` local translation, ZipVoice offline TTS, local ASR transcription, FTS5 + vector search, Wi-Fi transfer, Private Shelf, LAN acceleration, and `.plipx` plugins. Mac App Store builds omit external `.plipx` loading and third-party downloader sidecars, using native macOS `AVFoundation` for local ASR audio decoding. |
| **Windows** | Standalone desktop app (Tauri) via Website / GitHub Releases | Full native desktop capabilities (uses AI vision OCR for scanned PDFs) |
| **Linux** | Standalone desktop app (Tauri) via Website / GitHub Releases | Full native desktop capabilities (uses AI vision OCR for scanned PDFs) |
| **iOS** | [TestFlight beta](https://testflight.apple.com/join/ZxvZvK7W) / App Store build | Offline Apple Vision OCR, Private Shelf, Wi-Fi transfer, native offline TTS/translation (external `.plipx` plugins are excluded in App Store distribution builds) |
| **Android** | Direct APK via Website / GitHub Releases (with in-app updates) | Private Shelf, Wi-Fi transfer, native offline TTS/translation, and `.plipx` plugins |
| **Android E-Ink** | Dedicated lightweight APK via Website / GitHub Releases | Monochrome zero-motion mode enabled by default, universal 64/32-bit build without heavy local model runtimes, direct WebDAV sync, and `.plipx` plugins |
| **Web (PWA)** | [plip.ycheung.cn/app/](https://plip.ycheung.cn/app/) | Runs locally in the browser (IndexedDB), supports Bergamot offline translation, AI features, public WebDAV sync, and web-compatible `.plipx` plugins; no account required |

---

## 5. How do offline translation, PDF OCR, and offline TTS / audiobooks work?

### Translation & Language Study
Plip supports side-by-side and inline translation across **10 target languages**: Simplified Chinese (`zh-CN`), Traditional Chinese (`zh-TW`), Classical-to-Modern Simplified Chinese (`zh-CN-baihua`), Classical-to-Modern Traditional Chinese (`zh-TW-baihua`), English (`en`), Japanese (`ja`), Korean (`ko`), French (`fr`), Spanish (`es`), and German (`de`).

You can choose among four translation paths:
1. **Offline Bergamot Translator (MPL-2.0):** Fast, lightweight on-device neural translation (available on native apps and Web; Classical-to-modern Chinese uses local `llama.cpp` or AI).
2. **Native local models (`llama.cpp`):** Higher-accuracy offline translation models running locally on native apps, including Classical-to-modern Chinese.
3. **Encrypted desktop live-translation offload:** Route live translation from mobile/other devices to your own desktop over your network.
4. **Online AI models:** Translate chapters or full books with your chosen LLM provider and export translated/bilingual EPUBs.

Inline study tools include offline Chinese Pinyin, offline English phonics breakdowns (syllables, stress, silent letters, letter-sound rules), built-in and **MDict** dictionaries, inline word annotations, grammar breakdowns, and spaced-repetition vocabulary cards.

### Scanned PDF OCR
- **macOS & iOS:** Offline on-device **Apple Vision OCR** with no cloud dependency.
- **All platforms (macOS, Windows, Linux, iOS, Android, Web):** **AI vision-model OCR** fallback using your configured model provider.
- PDFs also support original page viewing with automatic margin cropping and text reflow mode.

### Offline TTS, Audiobooks & Local Transcription
- **Narration:** Listen with online neural voices or native offline TTS powered by **sherpa-onnx** and **ZipVoice** (supporting custom voice cloning and downloadable offline audiobook packs).
- **Synchronized study:** Live sentence highlight tracking and listen-while-translating.
- **Audio & Video transcription:** Local desktop speech-to-text transcription powered by **sherpa-onnx**, paired with interactive transcripts, Picture-in-Picture, and A–B loop playback. Mac App Store builds decode standard audio/video (`MP4`, `MOV`, `M4A`, `MP3`, `WAV`, `FLAC`) directly in-process via macOS `AVFoundation`.

---

## 6. How do the AI assistant, Web Search, and Plugin Integration work?

- **Intent-first reading & library Q&A:** Switch scopes between a pinned book, on-demand library search, or no-library general/web chat. Book answers include **cited passages (`[1]`)**, one-click jumps back to the source text, and rendered Markdown or Mermaid diagrams.
- **Local hybrid search (RAG), Knowledge Wiki & Reading Memory:** Native apps index your library locally with **SQLite FTS5 full-text search + vector embeddings** (with adjacent-chunk stitching and reranking) for hybrid semantic retrieval. Plip also builds a structured **Knowledge Wiki** (with `[[wikilinks]]`, cross-book synthesis, and **Obsidian Markdown export**) and maintains persistent **Reading Memory** across conversations, paired with interactive ask-user/approval cards and conversation history search.
- **Optional web search & webpage reading:** Toggle web access per chat (or via `/联网`). Zero-config **Built-in (`auto`)** mode combines keyless Exa semantic search, Open Library book metadata, Wikipedia/Baidu Baike, Bing News RSS, and DuckDuckGo Instant Answers with readable webpage extraction (plus native WebView fallback for JS-heavy pages without bypassing CAPTCHAs/login walls) and verifiable `[W1]` web source cards. In **Settings → AI**, you can also switch to **Model Native Web Search** (OpenAI Responses / Qwen API, with automatic fallback) or BYOK providers (**Tavily, Bocha, Zhipu, Perplexity, Brave, Exa, Serper, or self-hosted SearXNG**).
- **AI ↔ `.plipx` external plugin integration:** In non-App-Store builds, enabled external source plugins are bridged automatically by capability — the AI can search book catalogs and download/import books straight into your shelf (capped per turn to protect quotas, with edition confirmation when ambiguous), query external dictionaries, or export non-private book notes via export plugins.
- **Bring your own models (including local Ollama):** Connect your own API keys or endpoints — with built-in presets for **OpenAI, Claude (Anthropic), Gemini, DeepSeek, Qwen, GLM, Kimi, MiniMax, and Mistral**, any **OpenAI-compatible endpoint**, or **local Ollama** (for both chat and embeddings).
- **Strict privacy boundaries:** AI calls only send the passages/queries you trigger to the provider you configure. Books on the **Private Shelf** are completely isolated from library-wide AI indexing, Knowledge Wiki, Reading Memory, web search/fetch, and all external plugins. The built-in AI module can also be turned off completely in plugin settings.

---

## 7. How do `.plipx` plugins work?

Plip separates modular capabilities into two clear categories:

1. **Official built-in feature modules:** First-party AI (`plip.ai`) and Notes (`plip.notes`) modules are published in the [official plugin directory](https://plip.ycheung.cn/plugins/) and can be toggled on or off in settings if you prefer a minimal reader.
2. **Third-party external source plugins (`.plipx`):** Standard ZIP packages containing `manifest.json`, a single CommonJS `index.js`, and an optional icon, maintained independently outside the official repository. They support **4 capabilities**:
   - **Book sources** (`book-search`, `book-download`) — third-party book catalog plugins
   - **Media sources** (`media-resolve`, `media-collection`, `media-subtitles`) — third-party video/audio feed plugins
   - **External dictionaries** (`dictionary-lookup`)
   - **Note export targets** (`export-target`)

### Subscribing, security model & App Store boundaries
- **Decentralized subscription:** In **Settings → Plugins → Sources**, add any static HTTPS `registry.json` URL or shorthand `github:<owner>/<repo>` (which resolves to that repository's `plugins-latest` release `registry.json`), or import a local `.plipx` archive directly.
- **Verification:** Packages are verified with **SHA-256** integrity checks and **Ed25519 cryptographic signatures**. Updates show a permission diff whenever capabilities, domains, or auth requirements expand.
- **Isolation & SSRF defense:** External source plugins contain no custom UI code; they execute inside a restricted **Web Worker** with locked-down network/eval APIs, explicit public HTTPS `manifest.domains` allowlists, SSRF blocking, and host-managed encrypted secrets (Rust **AES-256-GCM** on native apps; isolated IndexedDB on Web).
- **Private Shelf hard-block:** External dictionaries and note exporters are blocked at the host layer from accessing Private Shelf books.
- **App Store builds:** Distribution builds compiled with `mode === 'app-store'` statically strip all external `.plipx` plugin loading code at build time.

See the [English Plugin Development Guide](./plugin-development/README.en.md) or [Manifest & Security Specification](./plugin-development/manifest-and-security.md) for full technical details.

---

## 8. How do offline model downloads and network-aware mirrors work?

Under **Settings → Download Route**, Plip supports three modes (defaulting to **Auto**):
- **Auto (fastest reachable):** Probes official origins (Hugging Face / GitHub Releases / Google Storage) and China mirrors (ModelScope / `hf-mirror.com` / `plip.ycheung.cn`) concurrently, automatically fails over on stalls or timeouts, and resumes downloads seamlessly with HTTP `Range` requests.
- **China Mirror Preferred** / **Official Direct Preferred:** Force your preferred primary route with automatic fallback.

Every downloaded model (`Hy-MT3-1.8B`, `llama.cpp` / `sherpa-onnx` runtimes, ZipVoice, SenseVoice, Bergamot packs), plugin archive, and installer is strictly verified with **SHA-256** (and Ed25519 / APK signature checks where applicable). See the [Domestic Mirror & Network-Aware Download Guide](./domestic-mirror.md#en).

---

## 9. How do backup, export, and migration work?

Plip is designed so your reading data is never trapped inside the app:

- **Full local ZIP backups (`plip-backup-v1`):** Export a portable `.zip` archive containing books, parsed chapters, shelves/collections, highlights, notes, bookmarks, reading and TTS settings, vocabulary cards, custom fonts, and optionally original binary book/PDF/media files. Default backups exclude Private Shelf items unless explicitly opted in. Restores support conflict strategies (`replace` or `skip`) and preserve local `isPrivate` protection.
- **Markdown notes export:** Export highlights and thought cards cleanly to Markdown (or extend export destinations via `.plipx` `export-target` plugins).
- **Translated EPUB & audiobook export:** Export whole-book translations as standard bilingual/translated EPUB files, and export downloadable offline audiobook packs.

---

<a id="zh-cn"></a>

## 常见问题（简体中文）

### 1. Plip 是什么？适合哪些人使用？

Plip 是一款跨平台、**本地优先的阅读与语言精读应用**，面向希望完全掌控个人书库、不愿被云账号或封闭格式绑定的读者。

它将以下能力整合在同一工作流中：
- 电子书、PDF、漫画、网页文章与本地音视频一体化阅读
- 离线与 AI 双语对照翻译、自带与 MDict 词典、语法解析与生词本间隔复习
- 多色划线、想法卡片、全文筛选、原文直达与 Markdown 笔记导出
- 在线神经语音与客户端离线听书（ZipVoice 音色克隆与离线听书包）、音视频交互字幕与本地转写
- 可选的单书伴读与跨全书库带引用 AI 问答（支持主流 API 或本地 Ollama）
- 自有 WebDAV 云同步、局域网加速与开放 `.plipx` 插件生态

适合深度阅读者、科研/文献读者、外语精读与备考者、漫画收藏者以及重视数据隐私的用户。

---

### 2. 需要注册账号吗？会把我的书上传到官方服务器吗？

**不需要。** Plip 采用本地优先架构，无需注册账号即可导入阅读。

- **默认完全保存在本机：** 书籍原文件、阅读进度、书签、划线笔记、译文、AI 对话、偏好设置与下载的离线模型默认只保存在你的设备本地，不含第三方广告 SDK 或跨应用追踪。
- **可选自有 WebDAV 云同步：** 开启云同步后，非私密书籍（含原版 PDF）、进度、书签、笔记、译文、桌面任务与 AI 对话仅同步到**你自己配置的 WebDAV 云盘**，Plip 服务器不留存书库内容、WebDAV 凭据或 AI 对话（原生客户端直连你的 WebDAV 服务器；网页版仅在浏览器跨域受限时通过无状态代理转发）。
- **可选局域网加速：** 原生客户端之间可在同一局域网内通过加密通道加速文件同步与桌面实时翻译卸载。
- **私密书架严格隔离：** 原生客户端的**私密书架**默认与云同步、默认备份、全书库 AI 索引/问答及外部 `.plipx` 插件完全隔离。

详见 [隐私政策](https://plip.ycheung.cn/privacy)。

---

### 3. 支持哪些电子书、文档、漫画与影音格式？

| 分类 | 支持格式 |
| :--- | :--- |
| **电子书** | EPUB（`.epub`、`.kepub`）、MOBI / AZW / AZW3 / KF8 / PRC、FB2（`.fb2`、`.fbz`、`.fb2.zip`） |
| **文档** | PDF（原版切边、重排、扫描件 OCR）、DjVu（`.djvu`、`.djv`）、TXT、Markdown（`.md`、`.markdown`）、HTML、DOCX、RTF、ODT *（桌面端另可借助本地 Word / Calibre 转换 `.doc` 及 KFX、CHM、LIT、LRF、PDB 等旧格式）* |
| **漫画** | CBZ（`.cbz`、`.zip`）、CBR、CB7、CBT — 支持日漫右翻双页与条漫垂直滚动 |
| **音视频** | 本地音频（`mp3`、`m4a`、`wav`、`flac`、`ogg`、`opus`、`aac`）与本地视频（`mp4`、`m4v`、`webm`、`mov`、`mkv`、`avi`），支持交互字幕、画中画与 A–B 复读 |
| **网页文章** | 输入 URL 自动抽取干净正文（原生客户端支持干净阅读视图与原网页模式切换） |

---

### 4. 支持哪些平台？App Store 版本与独立发行版有何区别？

| 平台 | 分发方式 | 说明 |
| :--- | :--- | :--- |
| **macOS（Apple 芯片）** | [官网](https://plip.ycheung.cn/) / [GitHub Releases](https://github.com/pskishere/plip/releases/latest) 独立 DMG，以及 App Store 构建目标 | 完整原生能力：离线 Apple Vision OCR、`llama.cpp` 本地翻译、ZipVoice 离线听书、本地 ASR 转写、FTS5 + 向量混合检索、Wi-Fi 传书、私密书架、局域网加速与 `.plipx` 插件。Mac App Store 构建会静态移除外部插件与第三方下载组件，本地语音转写改用 macOS 原生 `AVFoundation` 音轨解码。 |
| **Windows** | 官网 / GitHub Releases 独立安装包 | 完整原生桌面能力（扫描 PDF 使用 AI 视觉 OCR） |
| **Linux** | 官网 / GitHub Releases 独立安装包 | 完整原生桌面能力（扫描 PDF 使用 AI 视觉 OCR） |
| **iOS** | [TestFlight 测试版](https://testflight.apple.com/join/ZxvZvK7W) / App Store 构建 | 离线 Apple Vision OCR、私密书架、Wi-Fi 传书、原生离线听书与翻译（App Store 构建不含外部 `.plipx` 插件） |
| **Android** | 官网 / GitHub Releases 直装 APK（支持应用内断点续传更新） | 私密书架、Wi-Fi 传书、原生离线听书与翻译、`.plipx` 外部插件 |
| **Android 墨水屏** | 官网 / GitHub Releases 轻量专版 APK | 默认开启墨水屏黑白无动效模式、兼容 64/32 位、精简重型本地模型库，支持直连 WebDAV 与 `.plipx` 插件 |
| **网页版（PWA）** | [plip.ycheung.cn/app/](https://plip.ycheung.cn/app/) | 浏览器本地运行（IndexedDB），支持 Bergamot 离线翻译、AI、公网 WebDAV 同步与支持 `"web"` 平台的 `.plipx` 插件，无需登录 |

---

### 5. 离线翻译、扫描 PDF OCR、离线听书与本地转写如何工作？

- **翻译与精读：** 覆盖 10 种目标语言（含简体/繁体古文译白话），支持行间与双语对照，提供 4 条引擎路径：轻量离线 Bergamot（MPL-2.0）、客户端本地大模型（`llama.cpp`）、桌面端加密实时翻译卸载、以及在线 AI（支持导出整书双语 EPUB）；配套离线拼音、英语自然拼读拆解、自带与 MDict 词典、词汇标注、语法解析与生词本间隔复习。
- **PDF OCR：** macOS 与 iOS 支持完全离线的 **Apple Vision OCR**；全平台支持 **AI 视觉模型 OCR**，同时支持原版自动切边与文本重排。
- **听书与转写：** 支持在线神经语音及客户端离线本地 TTS（`sherpa-onnx` / ZipVoice 自定义音色克隆与离线听书包导出），支持高亮同步跟随与边听边译；桌面端支持本地 `sherpa-onnx` 语音转写（Mac App Store 构建通过 macOS 原生 `AVFoundation` 直接解码 MP4/MOV/M4A/MP3/WAV/FLAC）。

---

### 6. AI 问书、联网搜索与插件联动如何工作？隐私如何保障？

- **按需书库检索与多模式切换：** 支持在「单书伴读」「书库按需检索」与「不检索书库（通用/联网）」之间自由切换；普通闲聊或联网查询不会盲目扫描整库，书库回答附带原著引用 `[1]` 与一键原文跳转。
- **可选联网搜索与网页精读：** 可在输入框底部一键开关「联网」（或输入 `/联网`）。默认**内置免配置（`auto`）**模式综合 Exa 免密钥语义全网检索、Open Library 书目、维基/百度百科、Bing 新闻与 DuckDuckGo，并支持提取公开网页正文（原生端对 JS 渲染页自动回退至 WebView，且严格不绕过人机验证/登录墙），输出可核验的 `[W1]` 联网来源卡片；也可在 **设置 → AI** 切换**模型原生联网**（OpenAI Responses / 通义千问 API，不支持时自动回退）或自配 **Tavily、博查、智谱 Web Search、Perplexity、Brave、Exa、Serper、自建 SearXNG**。
- **AI 与外部 `.plipx` 插件联动：** 在非商店版本中，AI 会按标准能力自动联动已启用的外部源插件，支持在书源插件中搜书并直接下载导入书架（单轮限次保护额度、多版本先列出供确认）、调用外部词典查词，以及把公开书籍笔记导出到外部插件。
- **模型、知识 Wiki 与隐私边界：** 支持 OpenAI、Claude、Gemini、DeepSeek、Qwen、GLM、Kimi、MiniMax、Mistral、任意 OpenAI 兼容接口及**本地 Ollama**（对话与向量嵌入均支持）；客户端内置本地混合检索（SQLite FTS5 + 向量、相邻切片拼接与重排）、结构化**知识 Wiki**（支持 `[[双链]]` 与 **Obsidian Markdown 导出**）、持久**阅读记忆**及交互提问/历史检索。**私密书架**书籍严格禁止进入 AI 索引、知识 Wiki、阅读记忆、联网检索与外部插件调用，且内置 AI 模块可在插件设置中一键关闭。

---

### 7. `.plipx` 插件系统如何运作？如何添加第三方插件源？

Plip 将模块化扩展分为两类：
1. **官方内置功能模块：** 官方插件目录（[plip.ycheung.cn/plugins/](https://plip.ycheung.cn/plugins/)）分发一方 AI（`plip.ai`）与笔记（`plip.notes`）模块，可按需开关。
2. **第三方外部内容源插件（`.plipx`）：** 由第三方独立仓库维护的标准 ZIP 包（`manifest.json` + 单文件 CommonJS `index.js` + 可选图标），支持 **书源、媒体源、外部词典、笔记导出** 4 类能力。

- **去中心化订阅：** 在 **设置 → 插件 → 插件源** 中填写任意公网 HTTPS `registry.json` 地址，或直接输入 `github:<owner>/<repo>` 简写（自动解析为该仓库 `plugins-latest` Release 的 `registry.json`），也可直接导入本地 `.plipx` 包。
- **安全与隐私边界：** 所有包均执行 **SHA-256** 完整性校验与 **Ed25519** 数字签名校验，权限扩张时展示权限差异确认；插件在受限 Web Worker 中运行并受公网 HTTPS 域名白名单、防 SSRF、宿主加密密钥托管（原生 Rust AES-256-GCM / Web 隔离 IndexedDB）及私密书架硬拦截保护。App Store 渠道构建在编译与打包期静态裁剪全部外部插件加载代码。

详见 [插件开发文档](./plugin-development/README.md) 与 [Manifest 与安全规范](./plugin-development/manifest-and-security.md)。

---

### 8. 离线模型下载慢怎么办？如何切换国内镜像？

在 **设置 → 下载线路** 中提供三种模式（默认 `自动（按网络优选）`）：
- **自动（按网络优选）：** 下载前并发探活国内镜像（ModelScope / `hf-mirror.com` / `plip.ycheung.cn`）与官方源（Hugging Face / GitHub Releases / Google Storage），断流或超时时自动切换线路并通过 HTTP `Range` **断点续传**；
- 亦可手动指定 **国内镜像优先** 或 **官方直连优先**（失败仍自动回退）。

所有模型、运行库、插件与安装包均强制执行 SHA-256 校验，详见 [国内下载加速与切源指南](./domestic-mirror.md)。

---

### 9. 如何备份、导出与迁移书库？

- **本地整库 ZIP 备份（`plip-backup-v1`）：** 导出完整便携压缩包（含书籍、章节、书架、划线笔记、书签、阅读与语音设置、生词本、自定义字体及可选原文件；默认排除私密书架），恢复时支持替换/跳过策略并保留本地私密状态。
- **开放格式导出：** 支持笔记 Markdown 导出（及通过 `.plipx` 插件扩展其他导出目标）、整书双语 EPUB 导出与离线听书包导出。
