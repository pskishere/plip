# Plip 插件化架构设计文档

> [!IMPORTANT]
> **当前实现与规范**：以 [07-final-scope-and-spec.md](./07-final-scope-and-spec.md) 确认的笔记、Zlib、AI、YouTube 四大插件为准。视频、播放、下载、WebView 与 Tauri 原生桥接留在宿主。
>
> **后续优化**：通用安全、SDK 与生命周期见 [09-architecture-review-and-roadmap.md](./09-architecture-review-and-roadmap.md)；RAG、Agent Harness 与开源方案见 [11-rag-harness-upgrade-plan.md](./11-rag-harness-upgrade-plan.md)（2026-12-28）。待实施能力与现有接口分开记录。

## 当前文档索引

| 文档 | 内容摘要 |
| :--- | :--- |
| [07-final-scope-and-spec.md](./07-final-scope-and-spec.md) | 确认范围、四大插件边界、外部源包协议、安全红线 |
| [09-architecture-review-and-roadmap.md](./09-architecture-review-and-roadmap.md) | 架构评审、信任边界、SDK、数据生命周期及 P0–P3 验收清单 |
| [11-rag-harness-upgrade-plan.md](./11-rag-harness-upgrade-plan.md) | AI 专项路线：QMD / PageIndex / FastEmbed / AI SDK Harness V2 等选型，检索、证据、工具权限、任务恢复与评测 |
| [10-internal-feature-plugins-guide.md](./10-internal-feature-plugins-guide.md) | 一方受信任 Feature 插件的宿主 SDK、12 个扩展槽位、UI 原语/Token、编译与边界守卫（暂不对第三方开放） |
| [外部 Source 插件开发文档](../plugin-development/README.md) | 第三方 `.plipx` 内容源插件的唯一开发入口：快速入门、Manifest、安全、RPC、契约、测试、签名与发布 |

## 历史技术参考（非当前 API 规范）

以下仅保留具有独立技术分析或可复现实验价值的材料，原型接口、行数、路径和范围未必与现有实现一致。开发和发布以当前文档为准。

| 文档 | 保留价值 |
| :--- | :--- |
| [03-reader-decoupling.md](./03-reader-decoupling.md) | 阅读器耦合、不可变选区、导航与扩展点的原始分析 |
| [04-sdk-api.md](./04-sdk-api.md) | 注册式 API 和双运行时同步合并策略的历史设计 |
| [05-core-audit.md](./05-core-audit.md) | SQLite/IndexedDB、同步、任务、TTS、i18n 与构建边界的审计快照 |
| [06-design-review.md](./06-design-review.md) | 实施前实证评审与历史 [实验脚本](./06-probes.mjs) |

已被最终范围和现行开发指南覆盖的 01 总体旧草案、02 五模块旧蓝图、08 重复开发指南已从当前文档目录移除。历史版本仍可从 Git 记录查阅。

## 总体架构图（最新收敛版）

```mermaid
flowchart TB
    subgraph Host["Plip 应用宿主 (App-level Core)"]
        H1["阅读器核心: EPUB / PDF / 漫画 / 网页正文与原网页视图 (含 android-reader-browser)"]
        H2["全部视频与媒体能力: 播放器 / 后台播放 / ffmpeg / yt-dlp / ASR / 时间轴字幕 / 合集 UI"]
        H3["通用认证与安全: 内嵌登录 WebView / 浏览器 Cookie 导入 / Keychain / isPrivate 隔离"]
        H4["数据与同步: SQLite / IDB / Annotation & Bookmark 表 / CloudSync / DeviceEventBus"]
        H5["Tauri 原生桥接插件: android-google / android-youtube / android-reader-browser / android-updates"]
    end

    subgraph Builtin["官方 Feature 插件 (主界面运行时)"]
        B1["plip.notes (笔记中心 / 想法 / 导出 / Agent 工具)"]
        B2["plip.ai (Agent 对话 / 伴读抽屉 / 知识库入口)"]
        B3["非 App Store 原生端：默认 .plipx；Web / App Store：内置"]
    end

    subgraph External["可下载外部内容源包 (.plipx · Web Worker 沙箱)"]
        E1["plip.zlib (镜像 / 搜书 / 登录协议 / 下载链接解析)"]
        E2["plip.youtube (URL 匹配 / 登录声明 / 元数据 / 合集 / 字幕解析)"]
    end

    Builtin -- "Host SDK / 槽位 / 事件" --> Host
    External -- "受控 RPC: http / auth / storage / settings / log" --> Host
```

## 核心设计原则

1. **宿主扛重活，插件只管轻协议与垂直增强**：视频播放、后台播放、`ffmpeg`/下载、登录 WebView、Cookie 托管、钥匙串、入库同步与 Tauri 原生桥接插件一律留在宿主。
2. **双形态分层**：**笔记**与 **AI** 在非 App Store 原生端以随应用预装的独立 `.plipx` Feature 运行，Web 与 App Store 保留内置实现；**Zlib** 与 **YouTube** 作为 `.plipx` Source 包运行在受限 Worker 中，禁止直接导入主 WebView。Feature 与宿主共享主界面运行时，后续需完善可信插件机制。
3. **双轴解耦**：布局只管「入口放在哪、容量多大」；插件只管「提供什么能力与内容」。
4. **阅读器渐进解耦**：结合笔记与 AI 迁移动作，按需抽离 `DismissStack`、不可变选区快照、`reader.selection.action` 与 `reader.drawer`。
5. **双运行时同构与未知数据无损透传**：云同步与跨设备任务同时涉及 TS 与 Rust，在写入新插件字段前必须先完成透传、变更检测与删除/转私密清理验证。

## 渐进路线与实施状态

| 阶段 | 目标 | 状态 |
| :--- | :--- | :--- |
| **Phase 1** | 修复 `useDesktopComputeWorker.ts` 兜底；清理已移除新闻残留（`newsClient` / `fetch_news_feed` / `book.group === 'news'`）；补齐 `BookSidecar` TS+Rust `plugins` 无损透传与删除/私密清理 | ✅ 已完成 |
| **Phase 2** | 建立静态发行清单、`routes` / `menus` / `commands` 与书架/命令面板入口收敛（`sourceEntries`）；验证 `app-store` 下 Zlib 与外部插件模块零泄漏 | ✅ 已完成 |
| **Phase 3** | 落地 `.plipx` Web Worker 沙箱、Rust 宿主代理/隔离凭据/代签/版本平台兼容拦截、权限升级 diff、完整镜像故障切换 `plip.zlib` 与 InnerTube 全量解析 `plip.youtube`、外部书源/媒体源抽屉、插件合集生命周期（刷新/单条目导入）、`ShelfMediaSourceHost` 与 `VideoPlaybackActionBridge`、确定性 `.plipx` 打包与两阶段原子发布（CI `plugins-latest` & 静态源），并**彻底移除旧内置 Zlib / YouTube 站点协议、服务端 Zlib 代理（`zlib-api.mjs` / `shared/zlib-sites.json`）、旧 `youtube_login.rs` / `youtube-cookies.txt` 与全部旧模式兼容兜底**（宿主仅保留视频播放 / `yt-dlp` 下载引擎 / ASR / 通用浏览器 Cookie 读取，移动原生登录窗口直接写入插件加密凭据库） | ✅ 已完成 |
| **Phase 4** | 一方内置插件 **笔记**（`src/plugins/notes/`）与 **AI**（`src/plugins/ai/`）组件归位并经插件入口接入；声明式 `nav` / `commands` 贡献清单（`src/plugins/builtin.ts`）；Agent 工具提供者注册表；`reader.drawer` 扩展点（笔记面板 / 想法编辑器 / 伴读抽屉）；开关上下文取代 props 透传；`HIGHLIGHT_COLORS` 下沉与 `reader.selection.action` 声明式划词注册表；AI 保持单一插件（模型 Provider 与翻译归宿主） | ✅ 已完成 |
| **后续 P0** | 可信 Feature、签名身份持久化、私密数据宿主授权、Source 隔离加固 | 待实施 |
| **后续 P1** | 通用注册驱动、SDK 版本契约、激活失败恢复、数据生命周期 | 待实施 |
| **后续 P2 / P3** | 性能与诊断基线、独立 SDK 样例、声明式资源及生态开放 | 待实施，见 [09 评审路线](./09-architecture-review-and-roadmap.md) |
| **AI 专项 P0–P2** | 检索质量、原文证据、工具审批、自适应 RAG、上下文与任务恢复、开源实现验证 | 待实施，见 [11 AI 升级方案](./11-rag-harness-upgrade-plan.md) |
