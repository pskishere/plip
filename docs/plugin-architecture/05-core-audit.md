# 05 · 底层子系统深度审计（存储 / 同步 / 任务 / i18n / TTS / 主题 / 服务端）

> [!NOTE]
> 历史技术参考，仅保留独立分析/实验依据。此处方案、接口及源代码链接以当时实现为准，当前开发请参阅 [现行文档索引](./README.md#当前文档索引)。

本文记录除 `App.tsx` 与 `ReaderView.tsx` 之外的工程底层设施审计结果与约束。

## 一、双端存储差异：SQLite vs IndexedDB

| 端 | 位置 | 实际结构 |
| :--- | :--- | :--- |
| **Native (SQLite)** | `src-tauri/src/db.rs` | **13 张表**：`books`, `chapters`, `collections`, `pending_book_imports`, `ios_import_receipts`, `original_pdfs`, `annotations`, `bookmarks`, `ai_chats`, `kv`, **`rag_chunks`, `rag_chunks_fts` (FTS5), `pending_rag_indexes`** |
| **Web (IndexedDB)** | `src/lib/storage/db.ts` | **9 个 Store**（`DB_VERSION = 4`）：`BOOKS`, `CHAPTERS`, `COLLECTIONS`, `ANNOTATIONS`, `BOOKMARKS`, `AI_CHATS`, `KV`, `ORIGINAL_PDFS`, `ORIGINAL_FILES` |

**插件化策略**：
- 两端已共享 `kv` 表。绝大多数插件配置与小体量数据统一走 `ctx.storage.kv`（命名空间 `plugin:<id>:<key>`），**避免每增一个插件就升 IndexedDB `DB_VERSION`**。
- 仅重型索引插件（如 `ai.rag` FTS5、`plip.vocab` 词表）通过原生可选 `sqliteMigrations` 注册独立表，Web 端走 KV 或降级。
- `deleteBook(bookId)` 广播 `book:deleted` 事件，由各插件自行清理残留数据。

## 二、双运行时同步引擎

- **Web 端（TS）**：`src/lib/cloudSync.ts`、`src/lib/storage/bookSidecarSync.ts`（214 行）、`src/lib/storage/bookAssetSync.ts`（892 行）。
- **Native 端（Rust）**：`src-tauri/src/cloud_library.rs`（2,495 行）、`src-tauri/src/library_sync.rs`（3,533 行）。

**核心约束**：两端必须共享同构的 `BookSidecar.plugins` 命名空间与 4 种声明式合并策略（见 [04-sdk-api.md](./04-sdk-api.md#五注册同步数据contributessync)），并确保未知命名空间在两端都无损透传。

## 三、跨设备桌面任务队列与事件总线

- `src/lib/media/desktopComputeJobsCore.ts`（336 行）目前写死了 4 种任务联合类型（`youtube_transcript`、`youtube_download`、`book_translation`、`book_audiobook`）与 `VALID_KINDS` 集合，**在 `normalizeDesktopComputeJobStore` 时会直接丢弃未知 `kind`**。
- `src/lib/media/deviceEventBus.ts`（752 行）已具备完善的 `device.presence` / `job.*` / `library.updated` 协议，并通过 `BOOK_ID_PATTERN = /^book_[A-Za-z0-9_-]{1,120}$/` 防护路径/密钥泄露。

**改造结论**：
- `DesktopComputeJob` 泛型化为 `{ id, kind, bookId, status, createdAt, updatedAt, payload, progress? }`，**未知 `kind` 无损透传**。
- 新增 `contributes.desktopJobs`（`kind`、`capability`、`run(job, ctx)`、`renderRow`），让未来 OCR、漫画去字、PDF 重排、批量导 Anki 等重任务零改内核接入手机→桌面派发。

## 四、国际化（i18n）

- `src/lib/i18n/index.ts`（179 行）+ `src/lib/i18n/en.ts`（1,779 行）目前强绑定单一 `Message` key 联合类型，且 `loadCatalog` 硬编码 `en` / `zh-TW` / `ja`。
- **改造结论**：保留 Core 强类型 `translate(key)`，同时增加插件级懒加载 `ctx.i18n.register({ en, 'zh-TW', ja })`，各插件把词条放在自己目录内按需加载。

## 五、有声书 / TTS 引擎分层

- `src/hooks/useAudiobook.ts`（1,490 行）目前多处硬编码 `edge`、`local_zipvoice` 与 `offlineHit`。
- **改造结论**：抽象 `TtsEnginePlugin`（`id`、`label`、`status()`、`listVoices()`、`supports(lang, text)`、`synthesize(req)`、`settingsSection?`），让 `useAudiobook` 退化为纯播放状态机、时钟、定时停止与媒体会话桥接。

## 六、主题与 CSS Token 系统

- `src/index.css`（2,906 行）已有干净的语义 Token 层（`--plip-accent`、`--plip-bg`、`--plip-paper`、`--plip-surface*`、`--plip-ink*`、`--plip-task-*` 等）及 `[data-theme="dark"]` / `[data-paper="light|sepia|dark"]`。
- **改造结论**：功能专属样式随插件按需拆出（参考已独立的 `ComicReadingSurface.css`），并开放 `contributes.themes` 纯变量主题包。

## 七、原生子包、构建脚本与服务端边界

- **`src-tauri/` 已有 6 个独立子目录**：`android-app`、`android-google`、`android-local-mt`、`android-updates`、`android-youtube`、`apple-account`。后续可将 `zlib`、`news`、`youtube`、`local_tts`、`local_mt`、`rag` 继续升级为 `tauri::plugin::Builder` + Cargo features。
- **`scripts/`（16 个脚本）**：`fetch-ytdlp.py`、`sync-plip-youtube-cookies.mjs`、`prepare-*-local-mt.sh`、`prepare-*-zipvoice.sh` 明确归属对应插件，后续可按 Profile 决定是否拉取模型/二进制。
- **`server/plip-control.mjs`（502 行）路由边界**：

| 归属 | 路由 |
| :--- | :--- |
| **Core 基础设施** | `/`、`/privacy`、`/healthz`、`/api/releases/latest`、`/api/auth/providers`、`/admin`、`/api/device-events/*`、静态资源 |
| **插件 API 路由** | `/app/api/model/*` (`ai.core`)、`/api/claude-linked/*` (`ai.claude`)、`/app/api/tts/*` (`audio.edge-tts`)、`/app/api/translation-models/*` (`ai.translate`)、`/app/api/zlib/*` (`plip.zlib`)、`/app/api/news-article` (`plip.news`)、`/yt-embed` (`plip.youtube`) |
