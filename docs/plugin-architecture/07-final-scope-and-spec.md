# 07 · 最终确认范围与插件化规范（笔记 · Zlib · AI · YouTube）

> **本文档是当前最新确认的架构基线**，取代 `01`–`06` 中关于「新闻插件」及「全工程万物皆插件」的旧假设。`01`–`06` 保留作为历史调研与实证记录。

---

## 一、最终范围确认

### 1. 确认作为插件的 4 个模块

| 插件 | 推荐形态 | 插件内包含什么 | 留在宿主（Host）什么 |
| :--- | :--- | :--- | :--- |
| **Zlib** (`source.zlib`) | **可下载外部源包（`.plipx`）** + 编译期可裁剪 | 镜像域名与故障切换、搜书与分页解析、封面白名单、登录表单协议、下载链接解析、错误码映射 | 通用搜书 UI、下载器与进度/体积上限、去重、入书架、钥匙串与 Cookie 托管、同步 |
| **YouTube** (`source.youtube`) | **可下载外部源包（`.plipx`）**（底层引擎归宿主） | URL 匹配规则、登录域名与 Cookie 键名声明、视频元数据/播放列表/频道/订阅/字幕轨道 JSON 解析 | **全部视频能力**：播放器、嵌入/本地切换、后台播放、`ffmpeg` / `yt-dlp` 下载、ASR 转字幕、时间轴字幕阅读、合集卡片 UI、内嵌登录 WebView、浏览器 Cookie 导入 |
| **笔记** (`feature.notes`) | **一方内置插件**（`src/plugins/notes/`） | 笔记中心页（`NotesCenterView`）、想法抽屉（`ThoughtDrawer`）、笔记抽屉、Markdown 导出、划词「写想法」、Agent 工具（`search_my_notes` / `create_reading_note`） | `Annotation` / `Bookmark` 核心数据表、CRUD、阅读器正文高亮渲染、云同步协议 |
| **AI** (`feature.ai.*`) | **一方内置插件族**（`src/plugins/ai/`） | `ai.core`（多模型接入与 Provider 注册）、`ai.agent`（对话抽屉/Harness/工具注册表）、`ai.rag`（索引与检索）、`ai.companion`（伴读抽屉）、`ai.translate`（翻译面板与本地模型） | 私密书拦截守卫（`isPrivate`）、基础阅读会话接口、密钥安全存储、基础设置宿主页 |

> **为什么区分两种形态？**
> - **Zlib / YouTube** 属于**外部内容源**，绑死第三方网站协议、按地区/个人偏好可选、网站改接口时希望单独更新包修复，因此适合抽象成轻量的 **`.plipx` 协议包**（纯 JS/JSON 沙箱，不碰 DOM 和原生能力）。
> - **笔记 / AI** 属于**深度交互功能**，强依赖核心 UI、阅读器选区和本地数据库性能，适合做成**随应用构建的一方插件**（通过注册表接入，支持关闭/按需懒加载与商店裁剪）。

### 2. 已移除：「新闻」模块

- `src/components/news/NewsView.tsx` 与 `src/components/profile/NewsSettingsSection.tsx` 已在提交 `b7ff13b` 移除，[ProfileStatsView.tsx](../../src/components/profile/ProfileStatsView.tsx) 的 `SettingsPage` 也已收敛为 `'tasks' | 'ai' | 'voice' | 'library'`。
- **保留为宿主核心能力的网页阅读部分**（不再归入「新闻插件」）：
  - [newsArticleExtractor.ts](../../src/lib/news/newsArticleExtractor.ts)（网址正文提取与书架网页导入）
  - [ReaderWebUrlBar.tsx](../../src/components/reader/ReaderWebUrlBar.tsx)（原网页切换栏与内嵌视图）
  - [news.rs](../../src-tauri/src/news.rs) 中的网页抓取与 `*_reader_webview` 命令
  - [android-reader-browser](../../src-tauri/android-reader-browser/src/lib.rs)（Android 原网页浏览器桥接）
  - [IOSReaderSelection.swift](../../src-tauri/apple-account/IOSReaderSelection.swift) 中后半段的 iOS 原网页 WebView（建议后续拆分为 `IOSReaderWebView.swift`）
  - [server/plip-control.mjs](../../server/plip-control.mjs) 中的 `/app/api/news-article`
- **待清理的死「新闻」残留**：
  - [newsClient.ts](../../src/lib/news/newsClient.ts)（435 行，当前仅 `type NewsArticle` 被引用）
  - `news::fetch_news_feed`（[src-tauri/src/lib.rs](../../src-tauri/src/lib.rs)）
  - 7 处 `news:` / `group === 'news'` 特判：[App.tsx](../../src/App.tsx)、[ReaderTranslationPanel.tsx](../../src/components/reader/ReaderTranslationPanel.tsx)、[useBookTranslation.ts](../../src/hooks/useBookTranslation.ts)、[agentAppOperations.ts](../../src/lib/ai/agentAppOperations.ts)、[desktopWorkerPolicy.ts](../../src/lib/media/desktopWorkerPolicy.ts)、[ReaderView.tsx](../../src/components/reader/ReaderView.tsx)、[newsArticleExtractor.ts](../../src/lib/news/newsArticleExtractor.ts)（临时书语义建议改为通用的 `ephemeral`）。

### 3. 明确**不做成**用户插件的软件级能力

- **核心阅读器与格式解析**：EPUB / PDF / 漫画 / 网页正文与原网页视图。
- **全部视频与媒体能力**：统一播放器、后台视频播放（`video_background.rs`）、`ffmpeg` / `yt-dlp` 下载引擎、本地 ASR 字幕生成（`local_asr/`）、时间轴字幕阅读、合集 UI。
- **通用认证与网络基础设施**：内嵌登录 WebView、浏览器 Cookie 探测/解密/导入（`youtube_login.rs` 中的通用部分）、系统钥匙串（`credentials.rs`）、受控 HTTP 客户端。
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
  "id": "example.zlib",
  "name": "Zlib Source",
  "version": "1.0.0",
  "minAppVersion": "1.1.0",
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
      { "name": "email", "type": "email", "label": "Email" },
      { "name": "password", "type": "password", "label": "Password" }
    ]
  },
  "entry": "index.js"
}
```

**YouTube（媒体源）**
```json
{
  "id": "example.youtube",
  "name": "YouTube Source",
  "version": "1.0.0",
  "minAppVersion": "1.1.0",
  "platforms": ["desktop", "android", "ios"],
  "capabilities": ["media-resolve", "media-collection", "media-subtitles"],
  "domains": ["www.youtube.com", "youtube.com", "youtu.be"],
  "assetDomains": ["i.ytimg.com", "*.ytimg.com", "*.ggpht.com"],
  "urlMatchPatterns": [
    "https://*.youtube.com/*",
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
> - **`domains` vs `assetDomains`**：接口域名与封面/静态资源域名分离（支持 `*.cdn-zlib.sk` 通配符），`assetDomains` **绝不注入 Cookie**。完整镜像列表直接维护在插件 manifest 里（对标 [shared/zlib-sites.json](../../shared/zlib-sites.json) 现有 14 个镜像），后续换镜像只需发 `.plipx` 新版，无需重发 APP。
> - **`urlMatchPatterns`**：使用 Chrome Extension 风格的 Match Pattern 而非任意正则，杜绝主线程正则 ReDoS 风险。
> - **`platforms`**：明确原生端与 Web PWA 的能力差异；Web 端受浏览器 CORS 限制，且没有系统钥匙串和 `yt-dlp`，除非插件配套同源服务端代理（如现有 `/app/api/zlib/*`），否则在 Web 端明确禁用原生直连源。

### 3. 宿主 ↔ 插件双向契约

**宿主暴露给沙箱的 4 个极窄 RPC（不暴露 DOM / Tauri `invoke` / 钥匙串明文 / 数据库 / `ffmpeg`）：**
1. `host.http(req)` —— 安全策略对标现有 [http_client.rs](../../src-tauri/src/http_client.rs) 与 [zlib-api.mjs](../../server/zlib-api.mjs)：
   - 仅放行 `manifest.domains` 声明域名，**强制 HTTPS**、**屏蔽内网与回环 IP（防 SSRF）**、默认**禁止自动跟随重定向**（`redirect: 'manual' | 'deny'`，每跳重验白名单）；
   - **Cookie 仅按精确 `origin`（scheme + host + port）注入**，绝不跨域名/跨源透传；
   - 支持声明式请求签名（如 `auth: { kind: 'sapisidhash', origin: 'https://www.youtube.com' }`），由宿主用托管 Cookie 计算 `SAPISIDHASH` 等鉴权头，**插件永远拿不到 Cookie 明文**；
   - 沙箱 RPC 响应限制体积（如文本/JSON ≤ 4 MB）；**封面图与电子书大文件（最高 256 MB）绝不经过 JS 沙箱内存**，插件只返回 `{ url, headers? }`，由宿主直接流式下载并校验 MIME / 体积上限。
   - 所有调用强制带 `AbortSignal` 与超时（默认 15s），连续超时或崩溃自动熔断终止实例。
2. `host.auth` —— 同时支持表单登录与 Cookie 会话（插件只见登录状态，不见明文凭据）：
   - 通用：`getSession()` / `saveSession(meta)` / `clearSession()`（保存非敏感元信息，如邮箱、首选镜像站）
   - Cookie / WebView 源（如 YouTube）：`openLogin()`（唤起软件自带内嵌登录 WebView，按 `manifest.auth.cookieDomains` 自动收 Cookie 存钥匙串）、`hasCookies()` / `clearCookies()`
   - 桌面端浏览器导入（收编 [youtube_login.rs](../../src-tauri/src/youtube_login.rs) 通用能力）：`browserCookies.probe()` / `import(browser?)` / `importFile()`
3. `host.storage.get(key)` / `host.storage.set(key, value)` / `host.storage.remove(key)` —— 按 `pluginId` 隔离的轻量 KV（如首选镜像站、订阅频道缓存，替代 [youtubeSubscriptions.ts](../../src/lib/native/youtubeSubscriptions.ts)）。
4. `host.log(level, msg)` —— 受限日志（自动屏蔽私密书上下文）。

**宿主媒体管线对接（YouTube 等视频源不直接调用 `yt-dlp` / `ffmpeg` / ASR / 播放器）：**

| 场景 | 插件返回给宿主 | 宿主 `MediaHostService` 接手执行 |
| :--- | :--- | :--- |
| **播放与受限视频** | `resolveMedia(url)` → `{ playable: { kind: 'embed', url } \| { kind: 'stream', url } \| { kind: 'download-required' }, restricted }` | 可嵌入则走统一播放器/后台播放；受限或需离线副本则走宿主下载引擎（复用 `media_archive.rs`） |
| **无在线字幕回退** | `fetchCaptions({ track })` → 字幕数组（或空） | 有字幕直接存章节；为空时由宿主调度下载 + `local_asr` 本地转写（[prepareVideoTranscript.ts](../../src/lib/media/prepareVideoTranscript.ts)） |
| **订阅与合集** | `resolveCollection(url)` / `listSubscriptions()` / `listChannelPlaylists(url)` | 宿主生成稳定 ID `col_<pluginId>_<externalId>`、缓存订阅列表、渲染合集卡片与待看项 |

**外部源接口覆盖矩阵：**

| 宿主接口 | Zlib | YouTube |
| :--- | :---: | :---: |
| `host.http`（域名白名单 + 托管 Cookie + 可选 `auth` 签名） | ✅ | ✅（含 `sapisidhash`） |
| `host.auth`（表单凭据 / WebView 与浏览器 Cookie 导入） | 表单 | Cookie / WebView / 浏览器导入 |
| `host.storage`（按插件隔离 KV） | ✅ | ✅（含订阅缓存） |
| `host.log`（脱敏日志） | ✅ | ✅ |
| 宿主媒体管线对接（播放 / 后台播放 / 下载 / ASR） | — | ✅ |

**插件导出的标准方法：**
- **书源** (`book-search` / `book-download`)：
  - `search({ query, page })` → `{ items: [{ externalId, title, author, coverUrl, ext, sizeText }], pagination }`
  - `resolveDownload({ externalId, item })` → `{ url, headers?, fileName, format }` 或 `{ errorCode }`
  - `login(form)` / `logout()` / `account()` → `{ signedIn, label? }`
- **媒体源** (`media-resolve` / `media-collection` / `media-subtitles`)：
  - `resolveMedia(url)` → `{ externalId, title, author, duration, coverUrl, restricted, playable, captionTracks }`
    - `playable`: `{ kind: 'embed', url } | { kind: 'stream', url } | { kind: 'download-required' }`
  - `resolveCollection(url)` → `{ externalId, kind, title, author, coverUrl, items }`（宿主生成稳定 ID `col_<pluginId>_<externalId>`）
  - `listSubscriptions()` / `listChannelPlaylists(url)`
  - `fetchCaptions({ track })` → `[{ start, end, text }]`（无字幕时宿主自动走本地 ASR）

- **统一错误码枚举**（对齐 [zlibAccount.ts](../../src/lib/native/zlibAccount.ts) 现有 `messages` 映射）：插件只返回标准码（`network` / `timeout` / `rate_limited` / `auth_required` / `quota` / `unavailable` / `invalid_response` / `file_unavailable`），由宿主统一映射多语言文案。

---

## 三、关键耦合热点、生命周期与安全前提（实施前必须先处理）

1. **安全隔离红线（第三方插件硬前提）**
   - [tauri.conf.json](../../src-tauri/tauri.conf.json) 当前开启了 `"withGlobalTauri": true`，且 [lib.rs](../../src-tauri/src/lib.rs) 注册了近 180 个原生命令。**第三方 JS 严禁直接 `import()` 进主 WebView**，必须跑在无 DOM 权限的 Web Worker 或 QuickJS-WASM 沙箱中，并通过上述 4 个 RPC 通信。
   - 宿主代管 Cookie 必须按 **`pluginId` + 精确 `origin`** 强绑定，严禁跨插件读 Cookie 或访问 `isPrivate` 私密书。
   - 插件安装前校验 `manifest.json`、权限弹窗、SHA-256 完整性（后续可复用 `updater` 已有的 minisign 签名机制）。仅在「新增高危域名/权限」时要求重新确认权限，避免单纯更新镜像域名频繁打扰用户。
   - **商店合规提醒**：iOS/macOS App Store 对从外部下载可执行脚本及版权敏感来源有严格政策（指南 2.5.2 / 4.7 / 5.2）；第三方 `.plipx` 安装建议优先在桌面直发版、Android APK 和自建 Web 版开放。
2. **安装、更新、卸载与存量任务兜底**
   - **原子更新 + 回滚**：新版 `.plipx` 先解压校验到临时目录再原子切换，保留 1 份上一版本备份，新版本启动失败自动回滚或禁用熔断。
   - **任务不丢**：关联已卸载插件的待处理任务标记为 `blocked: 'plugin_missing'`（复用 `jobBlockReason` 机制），重装后自动恢复，不被 worker 误领或刷屏报错。
   - **卸载分级**：已导入的书、字幕、`col_<pluginId>_*` 合集与笔记全部留在宿主；卸载只删 `<app_data_dir>/plugins/<id>/` 与该插件 KV，**是否清除 Cookie/登录态由用户勾选决定**。
3. **发行裁剪基线**
   - [App.tsx](../../src/App.tsx) 顶层仍直接引用 `zlibAccount` / `zlibSearch` 并无条件声明 `ZlibSearchView` 的 `deferredTab`，需迁入按模式生成的静态入口清单，才能确保 `app-store` 构建产物中 Zlib 模块归零。
4. **跨端任务与同步隐患**
   - [useDesktopComputeWorker.ts](../../src/hooks/useDesktopComputeWorker.ts) 末尾 `else` 默认将未知任务当作 `book_audiobook` 执行，需改为显式 `else if (next.kind === 'book_audiobook')`。
   - [cloudSync.ts](../../src/lib/cloudSync.ts) / [bookSidecarSync.ts](../../src/lib/storage/bookSidecarSync.ts) 与 [library_sync.rs](../../src-tauri/src/library_sync.rs) 重建 `BookSidecar` 时会丢弃未知字段；在未来写入任何插件单书数据前，必须先完成双端只读透传、变更哈希检测与转私密/删书清理测试。
5. **一方插件「笔记 / AI」的最小先导解耦**
   - 将 [SelectionToolbar.tsx](../../src/components/reader/SelectionToolbar.tsx) 中的 `HIGHLIGHT_COLORS` 常量下沉到 `src/types/` 或 `src/lib/`，断开 [NotesCenterView.tsx](../../src/components/notes/NotesCenterView.tsx) 对阅读器工具栏组件的直接引用。
   - 迁移 `AiCompanionDrawer`（[ReaderView.tsx](../../src/components/reader/ReaderView.tsx)）、`ThoughtDrawer` 与 `PlipAgentDrawer`（[App.tsx](../../src/App.tsx)）时，优先抽出 **`ActivePageContext` + `DrawerRegistry`** 两个极薄原语，不必一上来造完大而全的 `ReaderSession`。
6. **4 个模块的最小解耦顺序**
   - **阶段 1（低风险）**：修复 `useDesktopComputeWorker.ts` 兜底 + 清理死 `news:` 残留 + 梳理 `IOSReaderSelection.swift` / `IOSReaderWebView.swift`。
   - **阶段 2（一方骨架 + Zlib 解耦）**：建立静态插件清单与最小 `routes` / `menus` / `commands` 注册表（直接驱动桌面侧栏、手机底栏、[DuoNavRail.tsx](../../src/components/shell/DuoNavRail.tsx) 和 [CommandPalette.tsx](../../src/components/common/CommandPalette.tsx)）；先用 **Zlib** 验证 `app-store` 彻底裁剪。
   - **阶段 3（外部源包 `.plipx` 试点）**：搭建 Worker/QuickJS 沙箱 + `host.http` / `host.auth` 代理，先把 **Zlib** 跑通「本地/URL 安装 → 搜索 → 登录 → 下载入库 → 卸载」，再接入 **YouTube**（同时收编 [BookshelfView.tsx](../../src/components/bookshelf/BookshelfView.tsx) 的 11 个 YouTube props 与 `CollectionCard`/`CollectionPendingList` 的 `YoutubeIcon` 硬依赖）。
   - **阶段 4（一方功能插件化：笔记 & AI）**：先抽 `HIGHLIGHT_COLORS` 与 `ActivePageContext` + `DrawerRegistry`，再迁移 **笔记** UI 与划词动作（借机抽离 `DismissStack` + 不可变选区快照 + `reader.selection.action`），最后反转 **AI Agent**（[agentEngine.ts](../../src/lib/ai/agentEngine.ts)）的工具注册表，保持 `Annotation` / `Bookmark` 表留在宿主。
