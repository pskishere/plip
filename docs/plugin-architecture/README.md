# Plip 插件化架构设计文档

> [!IMPORTANT]
> **最新确认范围见 [07-final-scope-and-spec.md](./07-final-scope-and-spec.md)**：插件范围已收敛为 **笔记 · Zlib · AI · YouTube**（新闻模块已移除，视频/播放/下载/WebView/Tauri 原生桥接全部留在宿主）。`01`–`06` 保留作为历史调研与实证快照。

## 文档索引

| 文档 | 内容摘要 |
| :--- | :--- |
| [07-final-scope-and-spec.md](./07-final-scope-and-spec.md) | **最新确认规范**：笔记 / Zlib / AI / YouTube 四大插件边界、新闻移除与残留清理、`.plipx` 外部源包协议与安全红线 |
| [08-plugin-developer-guide.md](./08-plugin-developer-guide.md) | **`.plipx` 开发者与发布指南**：包结构、`manifest.json`、宿主 RPC、打包脚本与去中心化 `registry.json` 静态托管 |
| [01-overview.md](./01-overview.md) | *(历史草案)* 现状耦合热点审计、双轴微内核定位、全量模块到插件映射、三端协同与风险红线 |
| [02-five-plugins.md](./02-five-plugins.md) | *(历史草案)* 原五大模块（含已移除新闻）的耦合度矩阵、依赖拓扑与逐一拆解蓝图 |
| [03-reader-decoupling.md](./03-reader-decoupling.md) | `ReaderView.tsx`（5,337+ 行）7 大死结解剖、`ReaderSession`、`ReaderSurfaceHandle` 与 13 个扩展点 |
| [04-sdk-api.md](./04-sdk-api.md) | 插件注册 API 规范：**注册菜单 · 注册配置 · 阅读页交互 · 同步数据**（附 `plip.vocab` 示例） |
| [05-core-audit.md](./05-core-audit.md) | 底层设施深度审计：SQLite/IndexedDB、TS+Rust 双运行时同步、跨设备任务队列、i18n、TTS、主题与构建边界 |
| [06-design-review.md](./06-design-review.md) | **实施前评审**。用构建和双端同步实验验证原方案，给出四项决策建议与验收条件 |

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

    subgraph Builtin["一方内置插件 (src/plugins/)"]
        B1["feature.notes (笔记中心 / 想法 / 导出 / Agent 工具)"]
        B2["feature.ai.* (core / agent / rag / companion / translate)"]
    end

    subgraph External["可下载外部内容源包 (.plipx · Worker / QuickJS 沙箱)"]
        E1["source.zlib (镜像 / 搜书 / 登录协议 / 下载链接解析)"]
        E2["source.youtube (URL 匹配 / 登录声明 / 元数据 / 合集 / 字幕解析)"]
    end

    Builtin --> Host
    External -- "4 个受控 RPC: http / auth / storage / log" --> Host
```

## 核心设计原则

1. **宿主扛重活，插件只管轻协议与垂直增强**：视频播放、后台播放、`ffmpeg`/下载、登录 WebView、Cookie 托管、钥匙串、入库同步与 Tauri 原生桥接插件一律留在宿主。
2. **双形态分层**：**笔记**与 **AI** 作为随应用发布的一方内置插件；**Zlib** 与 **YouTube** 的站点协议层支持抽象为可下载安装的 `.plipx` 外部内容源包（运行在沙箱内，禁直接 `import()` 进主 WebView）。
3. **双轴解耦**：布局只管「入口放在哪、容量多大」；插件只管「提供什么能力与内容」。
4. **阅读器渐进解耦**：结合笔记与 AI 迁移动作，按需抽离 `DismissStack`、不可变选区快照、`reader.selection.action` 与 `reader.drawer`。
5. **双运行时同构与未知数据无损透传**：云同步与跨设备任务同时涉及 TS 与 Rust，在写入新插件字段前必须先完成透传、变更检测与删除/转私密清理验证。

## 推荐渐进路线

| 阶段 | 目标 | 风险 |
| :--- | :--- | :--- |
| **Phase 1** | 修复 `useDesktopComputeWorker.ts` 的 `else` 兜底；清理已移除新闻模块的 `news:` / `newsClient` 残留；拆分 `IOSReaderSelection.swift` 与 WebView | 低 |
| **Phase 2** | 建立静态发行清单与最小 `routes` / `menus` / `commands` 注册表（驱动桌面侧栏、手机底栏、`DuoNavRail`、`CommandPalette`）；验证 `app-store` 下 Zlib 模块彻底裁剪 | 低 |
| **Phase 3** | 搭建 `.plipx` 沙箱与 4 个受控宿主 RPC（`http` / `auth` / `storage` / `log`）；先用 **Zlib** 跑通安装/搜索/下载/卸载，再迁 **YouTube** 并收编 `BookshelfView` 的 YouTube props | 中 |
| **Phase 4** | 迁移一方内置插件 **笔记**（数据留宿主）与 **AI**（反转 `agentEngine` 工具注册表），借机落地 `DismissStack` 与 `reader.selection.action` | 中 |

> **实施前历史待确认项**：如未来需支持插件单书跨设备同步，请同步推进 `cloudSync.ts`（TS）与 `library_sync.rs`（Rust）的 `plugins` 无损透传验证（见 [06-design-review.md](./06-design-review.md#四同步协议要单独上线)）。
