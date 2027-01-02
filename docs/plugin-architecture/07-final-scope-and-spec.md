# 07 · 最终确认范围与插件化规范（笔记 · Zlib · AI · YouTube）

> **本文档是当前最新确认的架构基线**，取代 `01`–`06` 中关于「新闻插件」及「全工程万物皆插件」的旧假设。`01`–`06` 保留作为历史调研与实证记录。
>
> 2026-12-28 补充：[09 架构合理性评审与优化路线](./09-architecture-review-and-roadmap.md) 对当前实现进行复盘，记录待完成的安全、SDK、生命周期及性能事项。本文保留原范围和实施里程碑。当前非 App Store 原生端的 Notes / AI 已演进为默认预装的 `plip.notes` / `plip.ai` 独立 Feature `.plipx`，Web / App Store 继续内置；具体开发接口以 [插件开发文档](../plugin-development/README.md) 为准。

---

## 一、最终范围确认

### 1. 确认作为插件的 4 个模块

| 插件 | 推荐形态 | 插件内包含什么 | 留在宿主（Host）什么 |
| :--- | :--- | :--- | :--- |
| **Zlib** (`plip.zlib`) | **可下载外部源包（`.plipx`）** + 编译期可裁剪 | 镜像域名与故障切换、搜书与分页解析、封面白名单、登录表单协议、下载链接解析、错误码映射 | 通用搜书 UI、下载器与进度/体积上限、去重、入书架、钥匙串与 Cookie 托管、同步 |
| **YouTube** (`plip.youtube`) | **可下载外部源包（`.plipx`）**（底层引擎归宿主） | URL 匹配规则、登录域名与 Cookie 键名声明、视频元数据/播放列表/频道/订阅/字幕轨道 JSON 解析 | **全部视频能力**：播放器、嵌入/本地切换、后台播放、`ffmpeg` / `yt-dlp` 下载、ASR 转字幕、时间轴字幕阅读、合集卡片 UI、内嵌登录 WebView、浏览器 Cookie 导入 |
| **笔记** (`feature.notes`) | **一方内置插件**（`src/plugins/notes/`） | 笔记中心页（`NotesCenterView`）、想法抽屉（`ThoughtDrawer`）、笔记抽屉、Markdown 导出、划词「写想法」、Agent 工具（`search_my_notes` / `create_reading_note`） | `Annotation` / `Bookmark` 核心数据表、CRUD、阅读器正文高亮渲染、云同步协议 |
| **AI** (`feature.ai`) | **一方内置插件**（`src/plugins/ai/`，单一开关） | Agent 对话标签页/抽屉（`PlipAgentDrawer`）、伴读抽屉（`AiCompanionDrawer`，经 `reader.drawer` 接入）、知识库（RAG）设置入口、划词「问 AI」 | 多模型接入与 Provider（`src/lib/ai/chat*` / `modelRuntime`）、整书翻译与本地模型、私密书拦截守卫（`isPrivate`）、密钥安全存储、基础设置宿主页 |

> [!NOTE]
> **AI 不再拆成 5 个子插件（决策记录）**：模型 Provider（原 `ai.core`）同时被宿主的整书翻译（`bookTranslation.ts` / `useBookTranslation.ts`）与划词查词（`WordLookupDrawer`）使用；翻译（原 `ai.translate`）还依赖本地 MT 与朗读管线，本就是阅读器核心能力。若把它们做成可关闭的子插件，会出现「关掉 AI 后翻译失效」的隐式依赖。因此两者归宿主；`agent` / `rag` / `companion` 共用同一份模型配置与私密书策略，对用户是一个功能，合并为单一开关 `feature.ai`。

> **为什么区分两种形态？**
> - **Zlib / YouTube** 属于**外部内容源**，绑死第三方网站协议、按地区/个人偏好可选、网站改接口时希望单独更新包修复，因此适合抽象成轻量的 **`.plipx` 协议包**（纯 JS/JSON 沙箱，不碰 DOM 和原生能力）。
> - **笔记 / AI** 属于**深度交互功能**，强依赖核心 UI、阅读器选区和本地数据库性能，适合做成**随应用构建的一方插件**（通过注册表接入，支持关闭/按需懒加载与商店裁剪）。

### 2. 已移除：「新闻」模块

- `src/components/news/NewsView.tsx` 与 `src/components/profile/NewsSettingsSection.tsx` 已在提交 `b7ff13b` 移除，[ProfileStatsView.tsx](../../src/components/profile/ProfileStatsView.tsx) 的 `SettingsPage` 也已收敛为 `'tasks' | 'ai' | 'voice' | 'library'`。
- **保留为宿主核心能力的网页阅读部分**（不再归入「新闻插件」）：
  - [webPageExtractor.ts](../../src/lib/web/webPageExtractor.ts)（网址正文提取与书架网页导入）
  - [ReaderWebUrlBar.tsx](../../src/components/reader/ReaderWebUrlBar.tsx)（原网页切换栏与内嵌视图）
  - [webpage.rs](../../src-tauri/src/webpage.rs) 中的网页抓取与 `*_reader_webview` 命令
  - [android-reader-browser](../../src-tauri/android-reader-browser/src/lib.rs)（Android 原网页浏览器桥接）
  - [IOSReaderWebView.swift](../../src-tauri/apple-account/IOSReaderWebView.swift)（已从 [IOSReaderSelection.swift](../../src-tauri/apple-account/IOSReaderSelection.swift) 独立拆分的 iOS 原网页 WebView）
  - [server/plip-control.mjs](../../server/plip-control.mjs) 中的 `/app/api/web-page`（及 [server/webpage-api.mjs](../../server/webpage-api.mjs) / 开发代理 `/api/web-page`）
- **已完成清理的死「新闻」与旧内置源残留**：
  - `newsClient.ts` 与 `news::fetch_news_feed` 已移除；
  - [ReaderView.tsx](../../src/components/reader/ReaderView.tsx) 最后一处 `book.group === 'news'` 特判已替换为基于 `Boolean(book.sourceUrl)` 的通用网页导入判断；
  - 旧内置 Zlib 服务端代理与站点表（`zlib-api.mjs` / `zlib-sessions.mjs` / `shared/zlib-sites.json`）及旧内置 `zlibAccount.ts` / `youtubeSubscriptions.ts` 已全部移除。

### 3. 明确**不做成**用户插件的软件级能力

- **核心阅读器与格式解析**：EPUB / PDF / 漫画 / 网页正文与原网页视图。
- **全部视频与媒体能力**：统一播放器、后台视频播放（`video_background.rs`）、`ffmpeg` / `yt-dlp` 下载引擎、本地 ASR 字幕生成（`local_asr/`）、时间轴字幕阅读、合集 UI。
- **通用认证与网络基础设施**：内嵌登录 WebView、浏览器 Cookie 探测/解密/导入（[browser_cookies.rs](../../src-tauri/src/browser_cookies.rs)）、系统钥匙串（`credentials.rs`）、受控 HTTP 客户端。
- **数据层与运维**：SQLite/IndexedDB、云同步（`cloudSync.ts` / `library_sync.rs`）、Google/Dropbox 登录、桌面更新、Android 更新。
- **现有 5 个自研 Tauri 原生插件**（`android-youtube`、`android-google`、`android-reader-browser`、`android-updates`、`desktop_update.rs`）：它们是 **Tauri v2 在 Android/桌面接入原生 API 的工程桥接机制**（无需修改 `src-tauri/gen/android/`），与用户可下载安装的 `.plipx` 业务插件包无关，继续留在软件宿主内。

---

## 二、`.plipx` 外部内容源插件包规范（用于 Zlib / YouTube）

### 1. 包结构与存放位置

```text
plip-source-example-1.0.0.plipx   # ZIP 包（通常几十 KB）
├── manifest.json                 # 元信息、能力声明、域名白名单、登录规则
├── icon.svg                      # 可选图标
└── index.js                      # 纯 JS 协议适配器（运行在 Worker / QuickJS 沙箱）
```

- **原生端安装路径**：`<app_data_dir>/plugins/<plugin-id>/`（macOS: `~/Library/Application Support/com.pskishere.plip/plugins/`）。
- **Web 端存储路径**：IndexedDB。
- **自定义资源协议**：仿照现有 `plipcomic://` / `plipmedia://` / `plipasset://`，后续如需读取插件静态资源可新增 `plipplugin://`（严格防 `../` 路径穿越）。

### 2. `manifest.json` 示例

**Zlib（书源）**
```json
{
  "id": "plip.zlib",
  "name": "Zlib Source",
  "version": "1.0.0",
  "minAppVersion": "1.0.2",
  "platforms": ["desktop", "android", "ios"],
  "capabilities": ["book-search", "book-download"],
  "domains": [
    "z-lib.by", "z-library.ec", "z-library.website",
    "z-lib.gd", "z-lib.gl", "z-library.qa", "zlib.bz",
    "z-library.sk", "z-lib.sk", "1lib.sk",
    "article.sk", "articles.sk", "z-library.im", "z-lib.fm"
  ],
  "assetDomains": ["*.cdn-zlib.sk"],
  "auth": {
    "type": "form",
    "fields": [
      { "name": "email", "type": "email", "label": "email" },
      { "name": "password", "type": "password", "label": "password" }
    ]
  },
  "entry": "index.js"
}
```

**YouTube（媒体源）**
```json
{
  "id": "plip.youtube",
  "name": "YouTube Source",
  "version": "1.0.0",
  "minAppVersion": "1.0.2",
  "platforms": ["desktop", "android", "ios"],
  "capabilities": ["media-resolve", "media-collection", "media-subtitles"],
  "domains": ["www.youtube.com", "youtube.com", "youtu.be"],
  "assetDomains": ["i.ytimg.com", "*.ytimg.com", "*.ggpht.com", "yt3.googleusercontent.com"],
  "urlMatchPatterns": [
    "https://*.youtube.com/*",
    "https://youtube.com/*",
    "https://youtu.be/*"
  ],
  "auth": {
    "type": "webview-cookies",
    "loginUrl": "https://accounts.google.com/ServiceLogin?service=youtube",
    "cookieDomains": [".youtube.com", ".google.com"],
    "signedInCookies": ["SAPISID", "__Secure-3PAPISID"],
    "allowBrowserCookieImport": true
  },
  "entry": "index.js"
}
```

> **字段设计说明**：
> - **`domains` vs `assetDomains`**：接口域名与封面/静态资源域名分离（支持 `*.cdn-zlib.sk` 通配符），`assetDomains` **绝不注入 Cookie**。完整 14 个镜像列表直接维护在 [plip.zlib manifest.json](../../src/plugins/zlib/source-package/manifest.json) 与插件脚本内，后续换镜像只需发 `.plipx` 新版，无需重发 APP。
> - **`urlMatchPatterns`**：使用 Chrome Extension 风格的 Match Pattern 而非任意正则，杜绝主线程正则 ReDoS 风险。
> - **`platforms`**：明确原生端与 Web PWA 的能力差异；Web 端受浏览器 CORS 限制，且没有系统钥匙串和 `yt-dlp`，原生直连外部源插件仅在 `desktop` / `android` / 非 App Store `ios` 端启用。

### 3. 宿主 ↔ 插件双向契约

**宿主暴露给沙箱的 4 个极窄 RPC（不暴露 DOM / Tauri `invoke` / 钥匙串明文 / 数据库 / `ffmpeg`）：**
1. `host.http(req)` —— 安全策略落地于 [http_client.rs](../../src-tauri/src/http_client.rs) 与 [plugin_host.rs](../../src-tauri/src/plugin_host.rs)：
   - 仅放行 `manifest.domains` 声明域名，**强制 HTTPS**、**屏蔽内网与回环 IP（防 SSRF）**、默认**禁止自动跟随重定向**（`redirect: 'deny' | 'manual'`，每跳重验白名单）；
   - **Cookie 仅按精确 `origin`（scheme + host + port）注入**，绝不跨域名/跨源透传；
   - 支持声明式请求签名（如 `auth: { kind: 'sapisidhash', origin: 'https://www.youtube.com' }`），由宿主用托管 Cookie 计算 `SAPISIDHASH` 等鉴权头，**插件永远拿不到 Cookie 明文**；
   - 沙箱 RPC 响应限制体积（如文本/JSON ≤ 4 MB）；**封面图与电子书大文件（最高 256 MB）绝不经过 JS 沙箱内存**，插件只返回 `{ url, headers? }`，由宿主直接流式下载并校验 MIME / 体积上限。
   - 所有调用强制带 `AbortSignal` 与超时（默认 15s），连续超时或崩溃自动熔断终止实例。
2. `host.auth` —— 同时支持表单登录与 Cookie 会话（插件只见登录状态，不见明文凭据）：
   - 通用：`getSession()` / `saveSession(meta)` / `clearSession()`（保存非敏感元信息，如邮箱、首选镜像站）
   - Cookie / WebView 源（如 YouTube）：`openLogin()`（唤起软件自带内嵌登录 WebView，按 `manifest.auth.cookieDomains` 自动收 Cookie 存钥匙串）、`hasCookies()` / `clearCookies()`
   - 桌面端浏览器导入（[browser_cookies.rs](../../src-tauri/src/browser_cookies.rs) 通用能力）：`browserCookies.probe()` / `import(browser?)` / `importFile()`
3. `host.storage.get(key)` / `host.storage.set(key, value)` / `host.storage.remove(key)` —— 按 `pluginId` 隔离的轻量 KV（如首选镜像站、订阅频道缓存）。
4. `host.log(level, msg)` —— 受限日志（自动屏蔽私密书上下文）。

**宿主媒体管线对接（YouTube 等视频源不直接调用 `yt-dlp` / `ffmpeg` / ASR / 播放器）：**

| 场景 | 插件返回给宿主 | 宿主 `MediaHostService` 接手执行 |
| :--- | :--- | :--- |
| **播放与受限视频** | `resolveMedia(url)` → `{ playable: { kind: 'embed', url } \| { kind: 'stream', url } \| { kind: 'download-required' }, restricted }` | 可嵌入则走统一播放器/后台播放；受限或需离线副本则走宿主下载引擎（复用 `media_archive.rs`） |
| **无在线字幕回退** | `fetchCaptions({ trackId })` → 字幕数组（或空） | 有字幕直接存章节；为空时由宿主调度下载 + `local_asr` 本地转写（[prepareVideoTranscript.ts](../../src/lib/media/prepareVideoTranscript.ts)） |
| **订阅与合集（含回退契约）** | 当 `url` 为合集而非单视频时，`resolveMedia(url)` 抛出 `Error('invalid_response')`，宿主自动回退调用 `resolveCollection(url)`；另支持 `listSubscriptions()` / `listChannelPlaylists(url)` | 宿主生成稳定 ID（`col_<pluginId>_<externalId>`；`plip.youtube` 兼容 `col_ytc_*` / `col_ytp_*`）、缓存订阅列表、渲染合集卡片与待看项；若主接口未返回条目，`plip.youtube` 内部依次回退至 InnerTube `next`（播放列表）或 Atom RSS（频道） |

**外部源接口覆盖矩阵：**

| 宿主接口 | Zlib (`plip.zlib`) | YouTube (`plip.youtube`) |
| :--- | :---: | :---: |
| `host.http`（域名白名单 + 托管 Cookie + 可选 `auth` 签名） | ✅ | ✅（含 `sapisidhash`） |
| `host.auth`（表单凭据 / WebView 与浏览器 Cookie 导入） | 表单 | Cookie / WebView / 浏览器导入 |
| `host.storage`（按插件隔离 KV） | ✅ | ✅（含订阅缓存） |
| `host.log`（脱敏日志） | ✅ | ✅ |
| 宿主媒体管线对接（播放 / 后台播放 / 下载 / ASR） | — | ✅ |

**插件导出的标准方法：**
- **书源** (`book-search` / `book-download`)：
  - `search({ query, page })` → `{ items: [{ externalId, title, author, coverUrl, ext, sizeText }], hasNext, totalPages? }`
  - `resolveDownload({ externalId, item })` → `{ ok: true, url, headers?, fileName, format? }` 或 `{ ok: false, errorCode }`
  - `login(form)` / `logout()` / `account()` → `{ signedIn, label? }`
- **媒体源** (`media-resolve` / `media-collection` / `media-subtitles`)：
  - `resolveMedia(url)` → `{ externalId, title, author?, duration?, coverUrl?, restricted?, playable, captionTracks? }`
    - `playable`: `{ kind: 'embed', url } | { kind: 'stream', url } | { kind: 'download-required' }`
    - 当 `url` 属于合集而非单个媒体时，应抛出 `new Error('invalid_response')` 以触发宿主自动回退至 `resolveCollection(url)`（参见 [mediaBookBuilder.ts](../../src/core/plugins/mediaBookBuilder.ts)）。
  - `resolveCollection(url)` → `{ externalId, kind, title, author?, coverUrl?, items }`（宿主生成稳定 ID `col_<pluginId>_<externalId>`；当主接口无条目时插件可执行降级抓取，最终为空返回 `items: []`）
  - `listSubscriptions()` / `listChannelPlaylists(url)`
  - `fetchCaptions({ trackId })` → `[{ start, end, text }]`（无字幕时宿主自动走本地 ASR）

- **统一错误码枚举**（定义于 [sourceProtocol.ts](../../src/core/plugins/sourceProtocol.ts) `SOURCE_ERROR_CODES`）：插件只返回标准码（`network` / `timeout` / `rate_limited` / `auth_required` / `quota` / `unavailable` / `invalid_response` / `file_unavailable`），由宿主统一映射多语言文案。

---

## 三、关键耦合热点、生命周期、安全红线与实施里程碑（已完成）

1. **✅ 安全隔离红线（已落地）**
   - 尽管 [tauri.conf.json](../../src-tauri/tauri.conf.json) 开启了 `"withGlobalTauri": true` 且 [lib.rs](../../src-tauri/src/lib.rs) 注册了大量原生命令，第三方 `.plipx` JS **严禁直接 `import()` 进主 WebView**，已统一运行在屏蔽 `fetch` / `XMLHttpRequest` / `WebSocket` / `EventSource` / `importScripts` / `WebTransport` 等的独立 Web Worker 沙箱中，仅经上述 4 个 RPC 通信。
   - **动态 `import()` 封堵**：由于应用 `csp` 为 `null`，`import()` / `import.meta` 作为语法无法靠屏蔽全局变量拦截，可绕过 `domains` 白名单。[pack-plipx.mjs](../../scripts/pack-plipx.mjs)（打包期）、[plugin_host.rs](../../src-tauri/src/plugin_host.rs)（暂存 / 安装 / 回滚 / 读取入口脚本期，同步校验 UTF-8）与 [sandboxRunner.ts](../../src/core/plugins/sandboxRunner.ts)（创建 Worker 前）三端统一拒绝（`plugin_forbidden_syntax`）；Worker 编译插件后立即锁死 `eval` / `Function` / 各类函数构造器与字符串定时器，防止运行时拼接源码绕过静态检查。
   - 宿主代管 Cookie 通过 [plugin_secrets.rs](../../src-tauri/src/plugin_secrets.rs) 按 **`pluginId` + 精确 `origin`** AES-256-GCM 加密强绑定，严禁跨插件读 Cookie 或访问 `isPrivate` 私密书。
   - 插件安装与更新前在 [plugin_host.rs](../../src-tauri/src/plugin_host.rs) 校验 `manifest.json`、版本/平台兼容性、权限 diff 确认卡与 SHA-256 完整性。
   - **商店合规边界**：`app-store` 构建通过 `import.meta.env.MODE !== 'app-store'` 与 `#[cfg(not(feature = "app-store"))]` 在编译与打包期彻底裁剪全部外部插件代码；客户端代码中不硬编码任何插件源 URL。
2. **✅ 安装、更新、卸载与存量任务兜底（已落地）**
   - **原子更新 + 回滚**：新版 `.plipx` 先解压校验到临时目录再原子切换，保留 1 份上一版本备份，支持一键回滚；连续超时/崩溃自动熔断禁用并允许用户重置。
   - **任务不丢**：关联已卸载插件的待处理任务标记为 `blocked: 'plugin_missing'`（复用 `jobBlockReason` 机制），重装后自动恢复，不被 worker 误领或刷屏报错。
   - **卸载分级**：已导入的书、字幕、`col_<pluginId>_*` 合集与笔记全部留在宿主；卸载只删 `<app_data_dir>/plugins/<id>/` 与该插件 KV，**是否清除 Cookie/登录态由用户勾选决定**。
3. **✅ 发行裁剪基线（已落地）**
   - [App.tsx](../../src/App.tsx) 已移除所有旧内置 Zlib / YouTube 顶层引用与静态页面；外部插件入口全部经插件注册表接入，确保 `app-store` 构建产物中外部插件模块归零。
4. **✅ 跨端任务与同步隐患（已落地）**
   - [useDesktopComputeWorker.ts](../../src/hooks/useDesktopComputeWorker.ts) 已改为显式匹配任务类型，避免将未知任务误当作 `book_audiobook` 执行。
   - [cloudSync.ts](../../src/lib/cloudSync.ts) / [bookSidecarSync.ts](../../src/lib/storage/bookSidecarSync.ts) 与 [library_sync.rs](../../src-tauri/src/library_sync.rs) 已补齐 `BookSidecar` 的 `plugins` 字段无损透传、变更哈希检测与转私密/删书清理。
5. **✅ 一方插件「笔记 / AI」解耦（已落地）**
   - [SelectionToolbar.tsx](../../src/components/reader/SelectionToolbar.tsx) 中的 `HIGHLIGHT_COLORS` 已下沉至 [highlightMarks.ts](../../src/lib/annotations/highlightMarks.ts)，断开 [NotesCenterView.tsx](../../src/plugins/notes/components/NotesCenterView.tsx) 对阅读器工具栏组件的直接引用。
   - **组件与业务归位**：`NotesCenterView` / `ThoughtDrawer` / `ReaderNotesDrawer` / `notesFilters` 已迁至 `src/plugins/notes/components/`；`PlipAgentDrawer` 及其子组件、`AiCompanionDrawer`、`KnowledgeBaseSettings` 与 AI 专属业务（`agentEngine` / `agentAppOperations` / `harness/` / `aiService` / `ragService` / `windowGeometry`）已迁至 `src/plugins/ai/`（`src/lib/ai/` 仅保留被翻译/查词/云同步共用的宿主模型运行时与 Provider 层）；宿主只经 [notes/entry.tsx](../../src/plugins/notes/entry.tsx) / [ai/entry.tsx](../../src/plugins/ai/entry.tsx) 引用插件。
   - **声明式贡献清单**：[notes/plugin.ts](../../src/plugins/notes/plugin.ts) / [ai/plugin.ts](../../src/plugins/ai/plugin.ts) 声明 `nav` / `commands` / `activate`，由 [builtin.ts](../../src/plugins/builtin.ts) 汇总；桌面侧栏、手机底栏、Duo 侧栏、CommandPalette 与「内置插件」设置页均从清单渲染，关闭插件即移除其全部入口。
   - **Agent 工具注册反转**：笔记插件通过 [register.ts](../../src/plugins/notes/register.ts) 调用 `registerAgentToolProvider`（懒加载工具实现），[agentEngine.ts](../../src/plugins/ai/agentEngine.ts) 只经 `loadAgentToolContributions` 读取注册表，AI 与笔记两个插件互不 import（由 `architecture.test.mjs` 守卫）。
   - **`reader.drawer` 扩展点**：[readerDrawerSlot.ts](../../src/components/reader/readerDrawerSlot.ts) 定义 `ReaderDrawerSession`（阅读器暴露给插件的窄会话）与 `panel` / `overlay` 两层挂载；笔记插件贡献「笔记面板」（含 Markdown 导出/复制）与「想法编辑器」，AI 插件贡献「伴读抽屉」，均按需懒加载为独立 chunk。[ReaderView.tsx](../../src/components/reader/ReaderView.tsx) 已不再 import 任何笔记 / AI 插件模块。会被划词工具栏、快捷键、查词共同驱动的状态（伴读消息、待问引文、当前想法）仍由阅读器持有，以只读字段 + 意图回调暴露。
   - **开关上下文**：[builtinPluginsContext.ts](../../src/core/plugins/builtinPluginsContext.ts) 由应用壳提供一次，`ReaderView` / `PlipAgentDrawer` / `ProfileStatsView` 直接读取，删除了逐层透传的 `notesEnabled` / `aiEnabled` props；Agent 引擎改用通用 `isPluginEnabled(pluginId)`，不再硬编码 `feature.notes`。阅读器内部对高亮渲染、工具栏按钮的开关判断保留——这些是宿主自有功能对插件状态的响应，不是耦合。
   - **目录语义**：`src/plugins/` 只放插件（一方 `notes` / `ai` 与外部源包 `*/source-package`）。YouTube 的宿主侧媒体适配层（`mediaSourceHost` / `videoPlaybackActions` / `videoPreOpen` / `collectionProvider`）属于宿主视频能力，已迁至 `src/lib/media/youtube/`。
6. **✅ 代码布局与边界守卫（已落地）**

   | 目录 | 放什么 |
   | :--- | :--- |
   | `src/core/plugins/` | 仅插件系统本身：一方插件清单与开关（`builtinPlugins` / `builtinPluginsContext`）、导航与命令编排（`workspaceNav`）、Agent 工具与划词动作注册表、外部源协议 / 沙箱 / 运行时 / 注册源（`sourceProtocol` / `sandboxRunner` / `pluginRuntime` / `pluginRegistry`）、源插件结果入库管线（`mediaBookBuilder` / `sourceEntries`） |
   | `src/plugins/` | 插件本体：`builtin.ts`（一方插件汇总）、`<id>/entry.tsx`（宿主可见的唯一入口）、`<id>/plugin.ts`（贡献清单）、`<id>/components/`（内部 UI）、`*/source-package/`（外部 `.plipx` 源码） |
   | `src/components/reader/readerDrawerSlot.ts` | 宿主阅读器对插件开放的 `reader.drawer` 接口 |
   | `src/lib/reader/` | 阅读器基础设施：`dismissStack`（Esc/返回关闭栈）、`selectionSnapshot`（不可变选区快照）——不是插件机制，从 `core/plugins/` 迁出 |
   | `src/lib/media/` | 宿主媒体能力：`videoPlaybackActions` / `shelfMediaSourceHost` 桥接接口、`youtube/` 适配层、[mediaSourceIdentity.ts](../../src/lib/media/mediaSourceIdentity.ts) |

   - **唯一的插件 ID 硬编码点**：所有插件导入的书与合集都显式写入 `mediaPluginId` / `mediaExternalId` / `sourcePluginId`，不再为无插件 ID 的旧数据做隐式推断。[mediaSourceIdentity.ts](../../src/lib/media/mediaSourceIdentity.ts) 统一提供 `collectionSourcePluginId` / `bookMediaPluginId` / `bookMediaKey(s)` 与唯一一处 `YOUTUBE_SOURCE_PLUGIN_ID` 常量（用于 YouTube 专属展示、合集规范 ID 与 yt-dlp 引擎对接）。`plip.zlib` 在宿主代码中零硬编码。
   - **刻意保留**：App 按标签 ID 把宿主数据传给插件页面（`NotesCenterView` / `PlipAgentDrawer`），划词工具栏中「标注 / 写想法 / 问 AI」由宿主定义、按 `notes` / `ai` 分组受开关控制——选区与 `Annotation` 写入归宿主所有，插件只负责呈现与开关，不再为两处调用抽象通用「页面贡献」接口。
   - **边界守卫测试** [architecture.test.mjs](../../src/architecture.test.mjs)：① 宿主只能经 `plugins/builtin` 与 `plugins/<id>/entry` 引用插件；② `core/` 与 `components/reader/` 不得引用任何插件模块；③ 插件之间互不引用；④ 字面量 `'plip.youtube'` 只允许出现在 `mediaSourceIdentity.ts`。违反即 `pnpm test` 失败。
7. **✅ 4 个模块的实施里程碑（全部完成）**
   - **阶段 1（✅ 已完成）**：修复 `useDesktopComputeWorker.ts` 兜底 + 清理死 `news:` 残留 + 独立拆分 `IOSReaderWebView.swift` + 补齐 `BookSidecar` 双端 `plugins` 透传与清理。
   - **阶段 2（✅ 已完成）**：建立静态插件清单与最小 `routes` / `menus` / `commands` 注册表（驱动桌面侧栏、手机底栏、[DuoNavRail.tsx](../../src/components/shell/DuoNavRail.tsx) 和 [CommandPalette.tsx](../../src/components/common/CommandPalette.tsx)），验证 `app-store` 变体彻底裁剪。
   - **阶段 3（✅ 已完成）**：落地 Web Worker 沙箱 + `host.http` / `host.auth` 代理与 AES-256-GCM Cookie 托管，跑通 `plip.zlib`（搜索 → 登录 → 下载入库 → 卸载）与 `plip.youtube`（解析 → 合集刷新/导入 → 字幕 → 订阅/播放列表），收编 [BookshelfView.tsx](../../src/components/bookshelf/BookshelfView.tsx) 媒体源接入，**彻底移除旧内置 Zlib 协议及服务端代理、旧 YouTube 站点协议（watch 页 / `playabilityStatus` / timedtext / InnerTube 字幕与合集）、旧 `youtube_login.rs` 与独立 `youtube-cookies.txt` Cookie 库**；宿主仅保留 `yt-dlp` 下载引擎（[youtube.rs](../../src-tauri/src/youtube.rs)）与通用桌面浏览器 Cookie 读取（[browser_cookies.rs](../../src-tauri/src/browser_cookies.rs)），Android / iOS 原生登录窗口直接写入插件加密凭据库。
   - **阶段 4（✅ 已完成）**：下沉 `HIGHLIGHT_COLORS`，完成一方内置 **笔记**（`src/plugins/notes/`）与 **AI**（`src/plugins/ai/`）组件归位、声明式 `nav` / `commands` 贡献清单、划词扩展注册表、Agent 工具提供者注册表、`reader.drawer` 扩展点与开关上下文；AI 子插件拆分经评估后放弃（见第一节决策记录），`Annotation` / `Bookmark` 核心表留在宿主。

---

## 四、复盘发现与待决策项（2026-12-24）

### 1. ✅ 清单校验双实现对齐

`.plipx` 清单有两套校验：TS（[sourceProtocol.ts](../../src/core/plugins/sourceProtocol.ts)，打包脚本 / 注册表 / 预览使用）与 Rust（[plugin_host.rs](../../src-tauri/src/plugin_host.rs)，安装时强制执行）。复盘用共享用例 [manifest-cases.json](../../src/core/plugins/fixtures/manifest-cases.json)（46 例）对照，发现 **TS 在 17 例上比 Rust 宽松**——包括接受 IP 字面量域名（`10.0.0.1`）、`.local` / `.internal` 内网名、`a..b` / `*.bak` 插件 ID、超过 32 条 URL 规则、带 `$` 的 Cookie 名、非布尔 `allowBrowserCookieImport` 等。后果是「打包与发布成功、用户安装失败」。现已把 TS 收紧到与 Rust 一致，并让两端测试读取**同一份**用例文件，以后任一端改规则而另一端没跟上都会让测试失败。

### 2. ✅ YouTube 宿主协议层与旧 Cookie 库已彻底收敛

已按「不保留旧模式、不做兼容兜底」原则彻底清除宿主内的并行 YouTube 协议与旧凭据体系：
- **Rust 宿主精简**：[youtube.rs](../../src-tauri/src/youtube.rs) 从 1,601 行精简至 491 行，仅保留 `yt-dlp` / `qjs` / `ffmpeg` sidecar 与受限视频下载命令（`youtube_download_video` / `youtube_cancel_download`），移除了全部 watch 页解析、`playabilityStatus`、timedtext、InnerTube 字幕与 6 个旧 IPC 命令；`youtube_login.rs`（2,386 行）与 9 个旧登录命令及 `youtube-cookies.txt` 旧库已删除，仅提炼通用桌面浏览器读取逻辑至 [browser_cookies.rs](../../src-tauri/src/browser_cookies.rs)。
- **单一凭据库（桌面 + 移动统一）**：`yt-dlp` 只从插件 AES-256-GCM 凭据库导出临时 Netscape Cookie（用完即删）；桌面端外部浏览器登录统一走通用命令 `plugin_auth_open_external_login`；Android（`android-youtube`）与 iOS（`IOSYoutubeSignIn.swift`）原生登录窗口改为通过 `plugin_auth_open_webview_login` 直接写入 `plip.youtube` 插件加密凭据库（并在 `app-store` 构建期裁掉）。
- **TS 与数据身份**：[native/youtube.ts](../../src/lib/native/youtube.ts) 从 583 行精简至 58 行（仅保留下载引擎桥接），移除了 `youtubeSource.ts` 与 `scripts/sync-plip-youtube-cookies.mjs`；字幕刷新、受限检测、登录 UI（`videoPlaybackActions` / `YoutubePreOpenModal` / `prepareVideoTranscript` / `useVideoSubtitles`）全部只走插件；[mediaSourceIdentity.ts](../../src/lib/media/mediaSourceIdentity.ts) 移除无 `mediaPluginId` / `sourcePluginId` 的旧数据隐式推断。

### 3. ✅ 扩展能力演进：稳底盘与拓生态（2026-12-25）

在保持上述安全红线与 `app-store` 零泄露裁剪的前提下，已完成两轮扩展能力建设：
- **Phase 1（稳底盘）**：
  - **UI 错误边界**：新增 [PluginErrorBoundary.tsx](../../src/components/common/PluginErrorBoundary.tsx)，隔离插件主视图、阅读器插件抽屉与插件管理面板的渲染异常，支持一键重试或停用故障插件；
  - **不卸载停用**：Rust 宿主（[plugin_host.rs](../../src-tauri/src/plugin_host.rs)）新增 `<plugin-id>.disabled` 持久化标记与 `plugin_set_enabled` 命令，停用时保留目录、配置与凭据并在执行入口硬拦截，前端在设置页提供开关；
  - **流式大文件下载**：新增 `plugin_download_to_temp` / `plugin_cancel_download` / `plugin_save_downloaded_file` / `plugin_read_downloaded_file` / `plugin_cleanup_download`，大文件按块直写临时盘、推送进度事件并支持取消，导入主链路直接消费本地路径（避免经 IPC 传回整本大字节数组）。
- **Phase 2（拓生态）**：
  - **通用 REST 写入与宿主密钥注入**：`plugin_http_fetch` 放行 `PUT` / `PATCH` / `DELETE` 并新增声明式 `bearer` / `basic` / `header` 密钥注入，明文密钥严格驻留在 [plugin_secrets.rs](../../src-tauri/src/plugin_secrets.rs) 的 AES-256-GCM 凭据库中，绝不透传给插件 JS；
  - **声明式插件配置**：`manifest.settings` 支持 `text` / `url` / `boolean` / `number` / `select` / `secret`（TS 与 Rust 共享 [manifest-cases.json](../../src/core/plugins/fixtures/manifest-cases.json) 对齐校验），宿主自动渲染 [PluginSettingsDrawer.tsx](../../src/components/profile/PluginSettingsDrawer.tsx) 并向沙箱暴露只读 `host.settings`（`get` / `getAll` / `hasSecret`）；
  - **新沙箱能力**：新增 `dictionary-lookup`（接入 [WordLookupDrawer.tsx](../../src/components/reader/WordLookupDrawer.tsx)）与 `export-target`（接入笔记中心与阅读器笔记抽屉），两者均在宿主侧对 `book.isPrivate` 硬拦截；
  - **三端统一 WebView 登录**：将 Android（[YoutubeSignInPlugin.kt](../../src-tauri/android-youtube/android/src/main/java/com/pskishere/plip/youtube/YoutubeSignInPlugin.kt) / [YoutubeLoginActivity.kt](../../src-tauri/android-youtube/android/src/main/java/com/pskishere/plip/youtube/YoutubeLoginActivity.kt)）与 iOS（[IOSYoutubeSignIn.swift](../../src-tauri/apple-account/IOSYoutubeSignIn.swift) / [ios_youtube_signin.rs](../../src-tauri/src/ios_youtube_signin.rs)）原生 WebView 登录窗口泛化为支持**任意** `webview-cookies` 插件（不再限定 YouTube），统一经 [plugin_secrets.rs](../../src-tauri/src/plugin_secrets.rs) 按声明域名映射入库；
  - **AI 专属逻辑归位**：原 `src/lib/ai/ragEvidence.ts` 及 RAG 专属运行辅助已迁入 `src/plugins/ai/`，`src/lib/ai/` 保持仅承载跨模块共用的宿主模型运行时与 Provider 层。
- **Phase 3（本体微内核与可调试性）**：
  - **宿主微内核与统一生命周期**：新增版本化 [pluginContext.ts](../../src/core/plugins/pluginContext.ts)（`PlipPluginContext`, `apiVersion: 1`，支持所有槽位注册与事件订阅在停用/升级/卸载时自动 LIFO 回收）、隐私隔离领域事件总线 [hostEvents.ts](../../src/core/plugins/hostEvents.ts)（默认 `allowPrivate: false`，阻止 `isPrivate` 书籍事件外泄）与稳定 Host SDK 入口 `@plip-host/sdk`（[featureHostBridge.ts](../../src/lib/native/featureHostBridge.ts)）；
  - **通用功能插件运行时与 6 大本体扩展槽位**：泛化 [featurePluginRuntime.ts](../../src/lib/native/featurePluginRuntime.ts) 与 [builtinPlugins.ts](../../src/core/plugins/builtinPlugins.ts) 支持任意功能插件；新增 [hostSlots.ts](../../src/core/plugins/hostSlots.ts)（`settings.section` / `workspace.page` / `reader.toolbar` / `host.command` / 声明式防 XSS `reader.theme` / 隐私隔离 `reader.block.decorator`），升级 [selectionActions.ts](../../src/core/plugins/selectionActions.ts) 为运行时 `reader.selection.action` 注册表，并将 `ActivePanel` 开放为可扩展面板 ID；已将 `KnowledgeBaseSettings` 迁入 `settings.section` 槽位（[ProfileStatsView.tsx](../../src/components/profile/ProfileStatsView.tsx) 零插件硬编码引用），并将 `NotesCenterView` 迁入 `workspace.page` 槽位（[App.tsx](../../src/App.tsx) 不再静态导入任何笔记插件页面组件），同时将 Notes / AI 迁入 `PlipPluginContext`；
  - **可插拔书籍格式解析管线**：新增 [parserRegistry.ts](../../src/lib/parsers/parserRegistry.ts) 并重构 [parsers/index.ts](../../src/lib/parsers/index.ts) 与 [bookFormats.ts](../../src/lib/parsers/bookFormats.ts)，所有内置解析器按需懒加载注册，支持优先级覆写、内容嗅探器（如 PalmDOC `.prc`）与动态扩展名识别，并经 `PlipPluginContext.registerBookParser` 与 `@plip-host/sdk` 开放；
  - **插件诊断与日志面板**：新增纯内存脱敏环形缓冲区 [pluginDiagnostics.ts](../../src/core/plugins/pluginDiagnostics.ts) 与 [PluginDiagnosticsDrawer.tsx](../../src/components/profile/PluginDiagnosticsDrawer.tsx)，采集 `host.log`、沙箱生命周期/熔断/UI 错误边界事件、方法调用耗时与错误码，以及仅含主机/状态码/耗时的脱敏网络遥测，支持一键重启 Worker、解除熔断与复制诊断报告（`app-store` 构建零引入）；
  - **`@plip-host/sdk` 收口与 Ed25519 签名验签**：新增类型化宿主 SDK [hostSdk.ts](../../src/core/plugins/hostSdk.ts) 并在 [build-feature-plugins.mjs](../../scripts/build-feature-plugins.mjs) 与 [featureHostBridge.ts](../../src/lib/native/featureHostBridge.ts) 中冻结内部路径蔓延（`plip.notes` 外部依赖已从 15 条内部路径收敛为 4 条稳定规范模块）；新增 [plugin-signing.mjs](../../scripts/plugin-signing.mjs) 并在 [plugin_host.rs](../../src-tauri/src/plugin_host.rs) 落地基于 `ring::signature::ED25519` 的域隔离验签（官方固定公钥 / 来源发布者公钥 / 未签名分层提示，篡改硬拒绝）；
  - **可插拔 i18n 与插件文案归位**：[languages.ts](../../src/lib/i18n/languages.ts) 与 [i18n/index.ts](../../src/lib/i18n/index.ts) 新增双层扩展接口并接入 `PlipPluginContext` 与 `@plip-host/sdk`——① **插件隔离词典**（`registerPluginTranslations` / `translatePlugin` / `localizePluginLabel` / `ctx.t`，按 `pluginId` 隔离且自动回退至宿主公共词条、随插件停用自动回收）；② **可插拔界面语言包**（`registerLanguagePack` + `useLanguageOptions`，驱动 [ProfileStatsView.tsx](../../src/components/profile/ProfileStatsView.tsx) 语言选择器与 `systemLocale` 匹配，禁止覆盖内置 4 语种，缺词安全回退）；已将 Notes（46 条，[notes/i18n.ts](../../src/plugins/notes/i18n.ts)）与 AI（294 条，[ai/i18n.ts](../../src/plugins/ai/i18n.ts)）共计 338 条插件专属文案从宿主 `src/lib/i18n/{en,ja,zhTW}.ts` 彻底回迁至各自插件内部（宿主词条由 2,032 条收敛为 1,694 条）。
