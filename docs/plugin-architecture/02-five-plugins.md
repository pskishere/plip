# 02 · 五大功能插件深度蓝图：AI · 笔记 · 新闻 · YouTube · Zlib

本文针对工程中最具代表性的 5 个垂直功能，逐一记录真实耦合点、跨插件依赖、数据边界与迁移要点。

## 一、耦合度矩阵（按拆分难度排序）

| 插件 | 复杂度 | 关键新内核能力需求 | 最隐蔽的耦合点（代码实证） |
| :--- | :--- | :--- | :--- |
| **1. Zlib** (`plip.zlib`) | ⭐ 低 | 路由 + `chrome.bottom: 'hidden'` + `library.importFile` | `#/search/login` 全屏时隐藏底栏与速拨（`src/App.tsx`） |
| **2. 新闻** (`plip.news`) | ⭐⭐ 中 | 临时书 `openVirtualBook` + 阅读器 Slot / 行为修饰器 | `ReaderView.tsx` 含 8 处 `book.sourceUrl` + 4 处 `book.group === 'news'`；且可选依赖 AI 翻译 |
| **3. 笔记** (`plip.notes`) | ⭐⭐ 中 | 「共享数据留 Core、UI/工具进插件」分层 | `Annotation` / `Bookmark` 被阅读器高亮、云同步、AI Agent 共用，表不能随插件拆走 |
| **4. AI** (`plip.ai.*`) | ⭐⭐⭐ 中高 | 服务总线 + **Agent 工具注册反转** | `agentEngine.ts` 硬编码 16 个反向操作全工程的工具；`ReaderView.tsx` 7 处直调 `onOpenAgentDrawer` |
| **5. YouTube** (`plip.youtube`) | ⭐⭐⭐⭐ 高 | `beforeOpen` 拦截管线 + 合集来源插件 + 媒体源解耦 | `BookshelfView.tsx` 含 11 个 YouTube 专用 props；`VideoReadingSurface.tsx` 混写本地视频与 YouTube 登录/下载；`plip-control.mjs` 含 `/yt-embed` |

## 二、跨插件依赖拓扑（实线=必需，虚线=可选）

```mermaid
flowchart TB
    Core["Plip Microkernel\n(Library + Book/Annotation DB + Sync + Reader Shell + Layout Slots + Command/Event/Tool Bus)"]

    Zlib["plip.zlib\n搜书 / 登录 / 下载"]
    News["plip.news\n新闻源 / 网页抓取 / 原网页视图"]
    Notes["plip.notes\n笔记中心 / 想法抽屉 / 导出"]
    YT["plip.youtube\n导入 / 合集 / 登录 / 预检 / 字幕任务"]

    subgraph AI["plip.ai 家族（拆为能力底座 + 子插件）"]
        AICore["ai.core\nProvider Registry / LLM & Translator Service"]
        AIAgent["ai.agent\nAgent Drawer / Harness / Tool Registry"]
        AIRag["ai.rag\n知识库索引 / 混合检索"]
        AIComp["ai.companion\n阅读页伴读抽屉"]
        AITrans["ai.translate\n划词与全书翻译"]
    end

    Zlib --> Core
    News --> Core
    Notes --> Core
    YT --> Core
    AICore --> Core

    AIAgent --> AICore
    AIRag --> AICore
    AIComp --> AICore
    AITrans --> AICore

    News -. "可选：service:translator" .-> AICore
    Notes -. "可选：command ai.ask" .-> AIAgent
    Core -. "可选：command ai.ask" .-> AIAgent
    Notes -. "反向注册工具\nsearch_my_notes / create_reading_note" .-> AIAgent
    YT -. "可选：桌面任务委托\ndesktopJobs" .-> Core
```

## 三、五大插件拆解详述

### 3.1 `plip.zlib`（推荐首个 POC）

- **收归文件**：
  - 前端：`ZlibSearchView.tsx`、`ZlibLoginView.tsx`、`src/lib/native/zlib*.ts`、`shared/zlib-sites.json`
  - Rust：`src-tauri/src/zlib_account.rs`、`zlib_search.rs`、`zlib_sites.rs`
  - Server：`server/zlib-api.mjs`、`server/zlib-sessions.mjs`
- **Contributions**：
  - Routes：`#/search`（`workspace.nav`，`priority: 'secondary'`）、`#/search/login`（声明 `chrome: { bottom: 'hidden' }`）
  - Menus：`shelf.header`（在线搜书）、`command.palette`（z-library 搜书）
  - Profile：`excludeProfiles: ['app-store', 'mac-app-store']`
- **所需 Core API**：`ctx.library.importFile(file, { dedupKey: { namespace: 'zlib', id }, metaPatch, lockKey })`（兼容历史 `book.zlibEditionId`）。
- **清理收益**：彻底移除分散在 `App.tsx`、`appRoutes.ts`、`CommandPalette.tsx` 中的 `ZLIBRARY_ENABLED` 与 `zlibLoginOpen` 判断。

### 3.2 `plip.news`

- **收归文件**：
  - 前端：`NewsView.tsx`、`NewsSettingsSection.tsx`、`ReaderWebUrlBar.tsx`、`useNewsTranslation.ts`、`src/lib/news/*`
  - Rust：`src-tauri/src/news.rs`（7 个命令）
  - Server：`server/news-feed.mjs`、`server/news-article-api.mjs`
- **Contributions**：
  - Route：`#/news`（`workspace.nav`，`priority: 'secondary'`）
  - Settings：`settings.pages` 注册 `id: 'news'`
  - Reader：`reader.overlay`（`ReaderWebUrlBar`）、`reader.surface`（`ReaderOriginalWebSurface`）、`reader.behavior`（`{ backLabel: '新闻', backRoute: '#/news', allowMarkFinished: false, autoTranslate: true, topInset: 96, articleStyle: 'web' }`）
- **所需 Core API**：
  - `ctx.reader.openVirtualBook(book, chapters, options)` —— 统一抽象内存态临时书（取代 `ephemeralBook` 与 `if (bookId.startsWith('news:'))`），可被未来 RSS / 邮件 / 剪藏插件复用。
  - 可选消费 `ctx.services.getOptional('ai.translator')`，移除 `NewsView` 对 `aiSettings` prop 的硬依赖。
- **清理收益**：清零 `ReaderView.tsx` 中全部 `book.sourceUrl` 与 `book.group === 'news'` 特判。

### 3.3 `plip.notes`

> **关键边界**：`Annotation` / `Bookmark` 数据表与 CRUD 必须留在 Core DB（保障阅读器高亮、多端云同步表结构稳定）。

- **留在 Core**：`Annotation` / `Bookmark` 类型、SQLite/IndexedDB 读写接口及 `annotation:changed` 事件。
- **收归插件**：`NotesCenterView.tsx`、`notesFilters.ts`、`ThoughtDrawer.tsx`、`ReaderDrawers.tsx` 中的 `NotesDrawer`、`formatNotesAsMarkdown`。
- **Contributions**：
  - Route：`#/notes`（`workspace.nav`，动态 `badge`）
  - Reader：`reader.drawer`（`notes`）、`reader.overlay`（`ThoughtDrawer`）、`reader.selection`（「高亮」「写想法」）
  - Book Context：`book.context`（「导出笔记」）
  - Agent Tools：`search_my_notes`、`create_reading_note`
- **跨插件降级**：「问 AI」改为 `ctx.commands.executeOptional('ai.ask', ...)`，无 `ai.agent` 时自动隐藏。

### 3.4 `plip.ai` 家族

拆为 1 个底座 + 4 个按需子插件：

| 子插件 | 职责 | 对应现有文件 |
| :--- | :--- | :--- |
| `ai.core` | Provider 注册表、`aiSettings`、`service:llm`、`service:translator` | `chatProviders.ts`, `*Connection.ts`, `modelRuntime.ts`, `modelSettings.ts`, Rust: `chatgpt/`, `claude.rs`, `gemini.rs`, `minimax.rs`, `*_cli.rs`, Server: `model-*.mjs` |
| `ai.agent` | Agent 抽屉/整页、Harness 运行时、**动态 Tool 注册表** | `PlipAgentDrawer.tsx`, `agentEngine.ts`, `harness/*`, `AgentConversation*`, `AgentSettingsFields.tsx` |
| `ai.rag` | 分块索引、混合检索、知识库设置 | `ragService.ts`, `ragEvidence.ts`, `KnowledgeBaseSettings.tsx`, Rust: `rag.rs` |
| `ai.companion` | 阅读页伴读抽屉 | `AiCompanionDrawer.tsx` |
| `ai.translate` | 阅读翻译面板、Bergamot 本地模型、全书翻译 | `ReaderTranslationPanel.tsx`, `wholeBookTranslation*`, `localTranslator.ts`, Rust: `local_mt*.rs`, Server: `translation-models.mjs` |

**`agentEngine.ts` 16 个工具归还原主映射**：

| 原工具 | 归属注册方 |
| :--- | :--- |
| `listLibraryBooks`, `getBookOverview`, `readChapterExcerpt`, `openBookPassage`, `traceTermInBook` | `core.library` / `core.reader` |
| `updateReadingAppearance` | `core.settings` |
| `ragSearchLibrary` | `ai.rag` |
| `searchMyNotes`, `createReadingNote` | `plip.notes` |
| `controlAudiobook` | `audio.core` |
| `clearCloudAudiobookPack` | `audio.offline-pack` |
| `controlTranslation` | `ai.translate` |
| `listDesktopJobs`, `enqueueDesktopWork` | `feature.desktop-jobs` |
| `dropboxSyncStatus` | `sync.dropbox` |
| `getReadingAnalytics` | `feature.stats` |

### 3.5 `plip.youtube`

- **先在 Core 抽象的 3 个通用接口**：
  1. **`beforeOpen` 打开拦截管线**：收编 `App.tsx` 中 ~85 行的 YouTube 受限检查 / 本地副本检查 / 字幕自动生成逻辑（漫画包检查也可复用）。
  2. **`CollectionSourceProvider` 合集来源注册表**：解除 `CollectionMeta` 对 `'youtube-playlist' | 'youtube-channel' | 'manual'` 的硬编码，清理 `CollectionCard.tsx` 与 `CollectionPendingList.tsx` 对 `YoutubeIcon` 的直接依赖，清空 `BookshelfView.tsx` 中 11 个 YouTube 专用 props。
  3. **`MediaSourceAdapter` 媒体源解耦**：拆分 `VideoReadingSurface.tsx`（1,561 行），让本地媒体与 YouTube 登录/Cookie/下载/桌面任务委托彻底解耦。
- **收归文件**：
  - 前端：`YoutubeImportDrawer.tsx`、`YoutubePreOpenModal.tsx`、`YoutubeIcon.tsx`、`src/lib/native/youtube*.ts`
  - Rust：`youtube.rs`、`youtube_collections.rs`、`youtube_innertube.rs`、`youtube_login.rs`、`ios_youtube_signin.rs`、`android-youtube`
  - Server：从 `server/plip-control.mjs` 抽离 `/yt-embed` 桥接路由为独立 `server/plugins/youtube-embed.mjs`
- **桌面任务**：向 `desktopJobs` 注册 `youtube_transcript`、`youtube_download` 处理器。
