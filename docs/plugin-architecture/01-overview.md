# 01 · 总体架构研究（微内核 + 双轴插件）

本文基于仓库真实代码结构与耦合点审计，定义 Plip 插件化演进的总体定位、边界与三端协同模型。

## 一、现状诊断

### 1.1 体量与耦合热点

| 层面 | 文件 | 行数 | 当前承担的职责 |
| :--- | :--- | ---: | :--- |
| 前端总控 | [`src/App.tsx`](../../src/App.tsx) | 3,215 | 路由、3 套导航布局、导入管线、YouTube 合集逻辑、私密书架、云同步、更新提示、AI Drawer、MiniPlayer、⌘K、新闻/网页打开 |
| 阅读器总控 | [`src/components/reader/ReaderView.tsx`](../../src/components/reader/ReaderView.tsx) | 5,337 | 多格式渲染分发（PDF/漫画/视频/网页/重排）、工具栏、划词、翻译、朗读联动、目录/笔记/搜索/AI 抽屉 |
| AI Agent | [`src/components/agent/PlipAgentDrawer.tsx`](../../src/components/agent/PlipAgentDrawer.tsx) | 2,101 | 对话 UI + 宿主绑定；[`agentEngine.ts`](../../src/lib/ai/agentEngine.ts) 硬编码 16 个 `tool()` |
| 书架与导入 | [`src/components/bookshelf/BookshelfView.tsx`](../../src/components/bookshelf/BookshelfView.tsx) | 1,578 | 书架布局 + 合集 + [`YoutubeImportDrawer.tsx`](../../src/components/bookshelf/YoutubeImportDrawer.tsx)（1,426 行） |
| 设置与统计 | [`src/components/profile/ProfileStatsView.tsx`](../../src/components/profile/ProfileStatsView.tsx) | 1,556 | 硬编码 `SettingsPage` 联合类型与所有设置面板分支 |
| 路由与分发 | [`src/appRoutes.ts`](../../src/appRoutes.ts) / [`src/lib/distribution.ts`](../../src/lib/distribution.ts) | 60 / 7 | 硬编码 `AppTab`、`AiSettingsPanel`、`ZLIBRARY_ENABLED`、`READING_STATS_ENABLED` |
| Rust 入口 | [`src-tauri/src/lib.rs`](../../src-tauri/src/lib.rs) | 436 | 集中 `mod` + `manage()` + 近 180 行全量 `invoke_handler!`，仅零星用 `#[cfg(not(feature = "app-store"))]` |
| 构建与服务端 | [`vite.config.ts`](../../vite.config.ts) / [`server/plip-control.mjs`](../../server/plip-control.mjs) | 182 / 502 | 硬编码 `offlineModules` 数组与各功能 API 中间件 |

### 1.2 实证案例：添加「新闻」功能渗透了 8 个核心文件、3 个运行时

1. `src/appRoutes.ts`：硬编码 `AppTab` 与 `AiSettingsPanel` 联合类型和 hash 解析。
2. `src/App.tsx`：`openNewsArticle`、`bookId.startsWith('news:')` 特判、`navItems`、`mobileNavItems`/`drawerNavItems` 手写 `filter`、`activePageContext`、`KeptPage`、`handleOpenNewsSettings`。
3. `src/components/profile/ProfileStatsView.tsx`：硬编码 `SettingsPage` 与菜单项、分支渲染。
4. `src/components/common/CommandPalette.tsx`：硬编码 `onSwitchTab` 联合类型。
5. `src/components/reader/ReaderView.tsx`：硬编码 `book.group === 'news'` 与 `book.sourceUrl` 控制默认翻译、返回文案、URL 条与原网页模式。
6. `src-tauri/src/lib.rs`：硬编码 `mod news` 与 7 条 `invoke_handler!` 命令。
7. `vite.config.ts`：硬编码挂载 `newsFeedApi()`。
8. `server/plip-control.mjs`：硬编码 `/app/api/news-article` 路由。

### 1.3 可复用的现有基础

- **延迟加载与保活原语**：`deferredTab`、`src/components/common/DeferredView.tsx`、`src/components/common/KeptPage.tsx`
- **数据驱动的格式清单**：`src/lib/parsers/book-formats.json`、`src/lib/parsers/bookFormats.ts`
- **Agent Harness 抽象**：`src/lib/ai/harness/types.ts`（事件驱动、工具选择、生命周期 Hook）
- **Tauri 原生插件经验**：`src-tauri/Cargo.toml` 已有 `tauri-plugin-plip-google`、`tauri-plugin-plip-youtube`、`tauri-plugin-plip-android-update` 与 `desktop_update::plugin()`
- **双端通用 KV 存储**：`src/lib/storage/db.ts` 与 `src-tauri/src/db.rs`
- **跨设备事件总线**：`src/lib/media/deviceEventBus.ts`

## 二、核心定位：先做「双轴一方微内核」，再谈外部插件

Plip 面对三大硬约束：
- **iOS/macOS App Store 审核**：禁止动态下发可执行 JS/原生代码。
- **Web PWA 离线缓存**：`vite.config.ts` 的 `offline-app` 插件静态生成 `sw.js` 与 `BUILD_ASSETS`。
- **多端编译裁剪**：macOS / Windows / Linux / iOS / Android / Web 共享一套前端代码。

因此建议分两层演进：
- **第一层（核心目标）**：编译期可组合、运行期可懒加载/启停的**一方微内核插件架构**（In-tree Plugin Registry）。保留完整 TS 类型检查、Vite tree-shaking、App Store 合规性与离线包生成。
- **第二层（可选未来）**：在同一套 `PluginContext` 与 Slot 协议之上，预留**声明式/沙箱化外部扩展**（CSS 主题、布局预设 JSON、外部数据源/词典/MCP 风格工具）。

## 三、双轴模型：「布局插件」与「功能插件」解耦

**核心原则：布局插件不认识具体功能 ID；功能插件不认识当前是桌面侧栏、手机底栏还是折叠屏右轨。**

以导航为例，目前 `src/App.tsx` 硬编码了：
```ts
const mobileNavItems = navItems.filter((item) => item.id !== 'search' && item.id !== 'news' && item.id !== 'notes');
const drawerNavItems = navItems.filter((item) => item.id === 'search' || item.id === 'news' || item.id === 'notes');
```
插件化后：
- **功能插件**只向 `workspace.nav` 注册 `{ id, command, label, icon, order, priority: 'primary' | 'secondary', badge }`。
- **布局插件**只声明容量规则：
  - `shell.desktop-rail`：按 `order` 渲染全部项。
  - `shell.mobile-floating-bar`：`primary` 最多渲染 3 项，其余自动溢出到 `nav.overflow` 速拨菜单。
  - `shell.duo-right-rail`：垂直排列到右侧专用列。

## 四、微内核最小边界

只有以下稳定原语留在 Core：
1. **领域核心模型**：`BookMeta`、`ChapterData`、`BookBlock`、`Annotation`、`Bookmark`、`CollectionMeta`（增加 `extensions?: Record<string, Record<string, unknown>>`，逐步替代扁平堆砌的插件专属字段）。
2. **注册表与总线**：`SlotRegistry`、`RouteRegistry`、`MenuRegistry`、`CommandRegistry`、`ServiceRegistry`、`EventBus`、`SettingsSchemaRegistry`。
3. **安全与隐私边界**：私密书架隔离（`isPrivate`）与 `secret` 密钥隔离由 Core 强制执行。
4. **生命周期与性能原语**：`KeptPage`、`DeferredView`、`MotionPresence`、`Drawer`、i18n 加载器、CSS Token 体系、`onMemoryPressure()`（对接 `release_memory_under_pressure`）。

## 五、全工程模块到插件的映射盘点

| 插件类别 | 建议插件 ID | 现有对应代码位置 | 依赖的 Native / Server |
| :--- | :--- | :--- | :--- |
| 布局插件 | `shell.desktop-rail` / `shell.mobile-floating-bar` / `shell.duo-right-rail` | `src/App.tsx` (2671–3055) | — |
| 核心业务 | `core.bookshelf` | `src/components/bookshelf/BookshelfView.tsx` 等 | `db.rs` |
| 核心业务 | `core.reader` + `surface.reflow` | `ReaderView.tsx` + `BlockRenderer.tsx` | — |
| 格式解析+表面 | `format.text` (`epub`/`md`/`txt`/`html`/`rtf`/`docx`/`odt`/`mobi`/`fb2`) | `src/lib/parsers/*` | `book_conversion.rs` |
| 格式解析+表面 | `format.pdf` | `PdfOriginalView.tsx`, `originalPdfPrep.ts` | — |
| 格式解析+表面 | `format.comic` (`cbz`/`cbr`/`cb7`/`cbt`/`djvu`) | `ComicReadingSurface.tsx`, `useComicReading.ts` | `comic_archive.rs`, `book_assets.rs` |
| 格式解析+表面 | `format.media` (音视频 + 字幕) | `VideoReadingSurface.tsx`, `mediaParser.ts`, `subtitleParser.ts` | `media_archive.rs`, `local_asr/` |
| 内容源插件 | `source.youtube` | `YoutubeImportDrawer.tsx`, `YoutubePreOpenModal.tsx`, `src/lib/native/youtube*` | `youtube*.rs`, `ios_youtube_signin.rs`, `android-youtube`, `/yt-embed` |
| 内容源插件 | `source.zlib` | `ZlibSearchView.tsx`, `ZlibLoginView.tsx`, `src/lib/native/zlib*` | `zlib_*.rs`, `server/zlib-api.mjs` |
| 内容源插件 | `source.news` | `NewsView.tsx`, `ReaderWebUrlBar.tsx`, `src/lib/news/*` | `news.rs`, `server/news-feed.mjs`, `server/news-article-api.mjs` |
| 阅读增强 | `feature.notes` | `NotesCenterView.tsx`, `ThoughtDrawer.tsx`, `NotesDrawer` | Core `db.rs`（数据表留 Core） |
| 阅读增强 | `feature.mindmap` | `BookMindMapDrawer.tsx` | — |
| 阅读增强 | `feature.dictionary` | `WordLookupDrawer.tsx` | — |
| 音频/朗读 | `audio.core` + `audio.edge-tts` / `local-zipvoice` / `offline-pack` | `useAudiobook.ts`, `MiniPlayerBar.tsx`, `src/lib/audio/*` | `edge_tts.rs`, `local_tts/`, `offline_audiobook.rs`, `ios_audiobook.rs`, `server/edge-tts.mjs` |
| AI 生态 | `ai.core` / `ai.agent` / `ai.rag` / `ai.companion` / `ai.translate` | `src/components/agent/*`, `src/lib/ai/*`, `src/lib/translation/*` | `chatgpt/`, `claude.rs`, `gemini.rs`, `minimax.rs`, `*_cli.rs`, `rag.rs`, `local_mt*.rs`, `server/model-*.mjs`, `server/translation-models.mjs` |
| 同步与运维 | `sync.dropbox` / `feature.desktop-jobs` / `feature.private-shelf` / `feature.stats` / `feature.updater` | `cloudSync.ts`, `DesktopJobRow.tsx`, `useMacUpdate.ts`, `useAndroidUpdate.ts` | `cloud_library.rs`, `library_sync.rs`, `dropbox_oauth.rs`, `ios_private_shelf.rs`, `desktop_update.rs`, `android-updates`, `device-events.mjs` |

## 六、三端协同与发行版 Profile

1. **Tauri Rust 端**：将重模块封装为 `tauri::plugin::Builder` 独立插件，并在 `src-tauri/Cargo.toml` 使用 Cargo features 按发行版裁剪；`src-tauri/src/lib.rs` 退化为插件装配入口。
2. **Node / Vite 服务端**：统一 `serverPlugins` 中间件注册表，同时被 `vite.config.ts` 与 `server/plip-control.mjs` 消费；`offlineModules` 从启用插件的 `contributes.offlineEntry` 自动收集。
3. **发行版 Profile 单一数据源**：`profiles/{web,desktop,mac-app-store,ios-app-store,android}.ts` 声明启用插件清单，逐步淘汰分散在代码里的 `ZLIBRARY_ENABLED`、`READING_STATS_ENABLED` 等开关。

## 七、关键风险红线

1. **守住首屏与移动端性能**：保留空闲预热（`requestIdleCallback`）、单章秒开（fast single-chapter open）与 `onMemoryPressure` 回收。
2. **不一次性重写 DB Schema**：历史扁平字段先通过 Repository Adapter 兼容读写，再渐进迁移至 `extensions`。
3. **禁止插件间直接相互 import**：统一走 `services` / `commands` / `events`。
4. **Slot 级 Error Boundary 隔离**：单个插件异常不能拖垮 Workspace 或 Reader。
