# 09 · 插件化合理性评审与优化路线（2026-12-28）

本文基于当前工作区实现复盘 [07 最终范围](./07-final-scope-and-spec.md)。保留现有四个插件及双形态架构，优先改善安全、解耦、兼容性和生命周期。下文标记为**待实施**的内容属于建议方案，不代表当前版本已经支持相应 API、权限或行为。

AI 领域的专项优化见 [11 · RAG 与 Agent Harness 升级方案](./11-rag-harness-upgrade-plan.md)，继续受本文宿主权限、信任等级与生命周期策略约束。

## 一、架构合理性

| 现有决策 | 评价与取舍 |
| :--- | :--- |
| 宿主保留阅读、存储、同步、音视频、认证及原生桥接 | 合理。核心数据和跨平台能力集中维护；无插件时仍可独立阅读。 |
| Source 与 Feature 两种运行形态 | 合理。变化频繁的站点协议通过受控 RPC 运行，深度界面扩展使用统一 React 运行时，避免为同一运行约束付出额外成本。 |
| `.plipx`、静态 `registry.json`、签名、安装暂存与回滚 | 合理。统一分发和管理，允许协议修复独立于应用发版。当前需要补足持久化信任与激活失败恢复。 |
| 12 个注册式扩展槽位、领域事件总线、自动释放 | 合理。宿主布局与插件贡献解耦。仍有官方插件特判、内部模块桥接和细粒度权限不足。 |
| Notes 与 AI 共享内置和独立包注册逻辑 | 合理。非 App Store 原生端可独立升级，Web 与 App Store 保留内置功能。需保证各渠道功能合同一致。 |
| TS / Rust 双端清单校验与统一数据透传 | 合理但有维护成本。共享测试向量比独立维护两份规范更可靠。 |
| App Store 静态裁剪外部插件 | 合理。继续保留渠道边界，避免将任意动态代码加载默认开放到商店版本。 |

当前最重要的目标是形成稳定的插件契约和可验证的信任边界。暂不扩大核心插件化范围，也不引入微前端、动态 Rust 模块、通用插件依赖树或新的重型运行时。

## 二、当前实现与待解决差距

| 优先级 | 实际观察 | 优化目标 |
| :--- | :--- | :--- |
| P0 | [featurePluginRuntime.ts](../../src/lib/native/featurePluginRuntime.ts) 使用 `new Function` 在主 WebView 激活 Feature；[featureHostBridge.ts](../../src/lib/native/featureHostBridge.ts) 仍开放数据库、原生桥等兼容模块；[tauri.conf.json](../../src-tauri/tauri.conf.json) 中 `withGlobalTauri: true`、`csp: null`。`require` 白名单可约束正常模块导入，不能形成独立安全边界。 | 官方可信 Feature 优先；不可信代码不得直接进入主 WebView。 |
| P0 | [plugin_host.rs](../../src-tauri/src/plugin_host.rs) 在暂存时验证签名，未签名包仍可安装；`StagedArchive`、`InstalledPluginInfo` 未持久化签名身份，`plugin_read_entry` 主要读取并校验入口文件。 | 安装、更新、回滚、激活均核对发布者身份、内容摘要、授权与信任等级。 |
| P0 | [pluginContext.ts](../../src/core/plugins/pluginContext.ts) 允许注册者设置 `allowPrivate` 或槽位隐私选项；官方 Notes 的 [registerCore.ts](../../src/plugins/notes/registerCore.ts) 有合法的私密笔记需求。 | 私密数据由宿主授权，第三方不能自行扩大权限；保留可信 Notes 必要的私密书本地操作。 |
| P0 | [sandboxRunner.ts](../../src/core/plugins/sandboxRunner.ts) 实现专用 Worker、禁用部分全局 API、静态语法检查、超时和存活探测；仍需在真实 WebView 中验证绕过、资源滥用及网络隔离。 | 加固 Source RPC、CSP 和配额，明确现有 Worker 是纵深防御措施，不能视作已证明的强沙箱。 |
| P1 | [App.tsx](../../src/App.tsx) 与 Feature 快照仍有 `aiExports`、`notesExports`、`aiInstalled`、`notesInstalled` 等具体插件判断；旧内置 ID、外部包 ID 并存。 | 通过统一插件身份映射和注册表驱动页面、导航、设置与交互，减少宿主特判。 |
| P1 | [hostSdk.ts](../../src/core/plugins/hostSdk.ts) 与 `PlipPluginContext` 有 API v1 常量，Manifest 目前主要通过 `minAppVersion` 检查兼容性；AI 仍依赖宿主内部路径。 | 独立 SDK 兼容版本、公开类型和领域服务，逐步移除内部模块桥接。 |
| P1 | 更新通常先替换安装目录，再处理 Feature 激活；旧版本可以手动回滚，当前没有完整的激活失败自动恢复。Feature 重载主要按版本识别。 | 以版本和内容摘要标识运行实例，实现激活健康检查、失败恢复和安全启动。 |
| P1 | 卸载当前会清除插件 KV；凭据是否清除由 `clearAuth` 决定，原生端可保留会话标记。宿主拥有的业务数据与插件私有数据生命周期尚需统一。 | 区分安装包、缓存、配置、凭据及用户业务数据，并明确迁移、保留和清除规则。 |
| P2 | Source 按需启动 Worker，Feature 启用后集中激活，重型 AI 模块已有部分懒加载。暂无本次评审的跨平台性能基准。 | 按贡献激活、空闲回收、RPC 并发与请求配额，以实测确定性能预算。 |

## 三、目标架构与信任模型（待实施）

插件的**运行形态**与**信任等级**分离。继续支持 `source` 和 `feature`；信任等级由宿主验证，不允许由 Manifest 自行授予。声明式资源作为后续可选扩展，不立即新增包类型。

| 等级或形态 | 适用范围 | 执行权限 |
| :--- | :--- | :--- |
| 官方可信代码 | `plip.notes`、`plip.ai`，以及后续经明确审核和授权的 Feature | 可使用主界面运行时，经限定 SDK 取得宿主能力。 |
| 第三方 Source | 在线书源、媒体源、外部词典、笔记导出 | Worker 与受控 RPC；禁止直接获取 DOM、宿主数据库、原生桥和私密书内容。 |
| 声明式资源（后续） | 主题、语言包、简单配置 | 宿主校验数据结构并负责渲染，无需执行插件 JavaScript。 |

### 1. 发布者身份与授权

- 将 `pluginId`、发布者公钥指纹、版本、包 SHA-256、签名验证结果及已授权权限持久化到安装记录。使用经验证的应用包来源给内置默认插件建立可信身份；外部包须按独立分发的签名规则处理。
- 保留 `plip.*` 官方命名空间，禁止未经授权的发布者覆盖。更新和回滚时核对身份及哈希；同一版本内容变化视为独立修订，正式发布必须递增版本。
- 官方签名验证与发布者身份确认分开；来源提供的公钥能证明包与该公钥匹配，不能单独证明发布者可信。密钥轮换、撤销及权限增加必须有明确策略。
- 第三方 Feature 在隔离与信任机制完备前不建议开放正式安装。若未来需要支持，先研究独立 WebView/进程与声明式 UI/RPC，避免将完整宿主模块作为第三方 API。
- 私密书、网络、文件、模型和数据写入等权限分别由宿主执行授权；事件订阅、页面传参、工具调用、导出及日志均检查相同的权限策略。默认拒绝，信任等级本身也不等价于所有数据权限。

### 2. SDK 收敛与宿主无感知

保留现有 12 个槽位作为演进起点，逐步将 `App.tsx` 的具体插件分支改成通用注册贡献。统一 `plip.notes` / `plip.ai` 包 ID 与历史内置标识的映射，兼容既有开关和用户卸载状态。

建议按领域收敛服务，以下名称仅为拟议接口，当前未实现：

| 服务 | 职责 |
| :--- | :--- |
| `host.library` | 查询书籍、合集，按权限返回最小数据快照 |
| `host.reader` | 阅读会话、不可变选区、受控导航与交互 |
| `host.annotations` | 标注和笔记查询、写入、导出 |
| `host.models` | 复用宿主的模型配置、调用与私密策略 |
| `host.storage` | 插件命名空间内的数据与配置 |
| `host.tasks` | 可取消的后台任务及进度 |

SDK 不暴露数据库连接、任意 Tauri `invoke` 或其他插件的内部实现。新增插件应通过公开接口工作；旧 AI 兼容别名按实际调用迁移，最后删除。所有新注册都使用作用域化 `ctx`，保持自动释放和生命周期一致。

### 3. 独立演进的版本契约

建议新增 SDK 版本范围及可选的数据结构版本。下例是**提案**，不要直接用于当前 Manifest：

```json
{
  "id": "plip.notes",
  "version": "1.1.0",
  "sdkVersion": "^1.0.0",
  "minAppVersion": "1.0.2",
  "dataSchemaVersion": 1
}
```

- `version` 表示插件代码；`sdkVersion` 表示兼容的宿主 SDK；`minAppVersion` 继续表示运行所需的最低应用版本；`dataSchemaVersion` 仅适用于插件持久化数据的迁移。
- 采用兼容性优先的演进方式，并发布可供仓库外开发的 SDK 类型、示例及构建模板。
- TS / Rust / Web 使用共享 Manifest 测试向量，并增加旧宿主与新插件、新宿主与旧插件、升级及回滚的契约测试。旧 Manifest 保持兼容，采取显式迁移策略。
- Manifest 的能力声明与实际注册点、领域服务权限建立映射。当前 Feature 的五类 `capabilities` 不等价于所有 12 个槽位的细粒度授权。

## 四、生命周期与数据策略（待实施）

```mermaid
flowchart TD
    A[下载候选包] --> B[验证签名身份、摘要、SDK 与授权]
    B --> C[暂存候选版本并保留当前版本]
    C --> D[隔离预检与数据迁移检查]
    D --> E[受控激活与健康检查]
    E -->|通过| F[提交新版本与数据状态]
    E -->|失败| G[恢复上一个可用版本]
    D -->|失败| G
    G --> H[记录诊断并提供手动处理]
```

原子切换须考虑注册表、包文件、插件数据及正在进行的任务。候选插件的预检不应提前修改用户数据，迁移应具备事务或可恢复方案。Feature 与 Source 均以新旧运行实例的生命周期和摘要为边界，防止旧异步回调写入新状态。持续启动失败时进入仅启用核心功能的安全模式；用户可按插件恢复。

数据分类及目标行为：

| 操作 | 安装包与缓存 | 用户配置及业务数据 | 凭据 |
| :--- | :--- | :--- | :--- |
| 禁用 | 保留包，释放运行资源 | 保留 | 保留；停止使用 |
| 更新 | 保留可回滚版本 | 版本化迁移 | 按新授权及域名范围裁剪 |
| 卸载 | 删除安装包，可清缓存 | 默认保留用户配置及业务数据 | 由用户明确选择是否清除 |
| 重装 | 重新验证安装包 | 同身份且兼容时恢复 | 验证身份、权限与适用范围后恢复 |
| 清除插件数据 | 不影响宿主核心 | 单独确认后清除插件独有数据 | 可独立撤销 |

业务数据包括笔记、标注、会话和用户创建的内容。宿主拥有的读书笔记、高亮、书籍和同步数据应延续既有生命周期；插件创建的数据按命名空间和明确归属处理。注意：当前卸载会清空普通插件 KV，表格中的默认保留用户配置属于待实施变化。

## 五、实施顺序与验收标准

### P0：建立可信执行边界

- [ ] 安装记录持久化发布者、摘要、签名状态及权限；验证官方命名空间、同 ID 跨发布者替换、篡改、回滚与权限增加。
- [ ] 限制非官方 Feature 进入主 WebView，兼容应用内置默认插件的可信来源。
- [ ] 私密数据授权由宿主强制执行；对事件、工作区、选区、Agent 工具、导出等增加拒绝测试；保留官方 Notes 本地私密书操作。
- [ ] 加固 Source Worker 与宿主 RPC：真实 WebView 的 API 封锁和 CSP 验证、请求并发/次数/消息体积配额、超时取消及 DNS/重定向复检。

### P1：稳定契约与生命周期

- [ ] 新增通用工作区、命令、设置和阅读器贡献时，不需要修改 `App.tsx` / `ReaderView.tsx` 的插件专属逻辑。
- [ ] 统一官方内置与外部包 ID 映射；Web/App Store 与独立发行渠道共用功能注册合同。
- [ ] 发布可版本化的 SDK 类型与契约测试；逐步收敛 AI 对宿主内部路径的依赖。
- [ ] 更新后激活失败自动恢复已验证旧版本及可恢复的数据状态；应用异常退出后可以进入安全模式。
- [ ] 禁用、卸载、重装和清除数据有明确语义；插件数据删除不误伤宿主内容。

### P2：性能与可观测性

- [ ] 记录冷启动、首次激活、复用、切换阅读器页面、更新后释放的耗时及内存变化；分别在 Desktop、Android、iOS、Web 运行。
- [ ] 根据基准制定资源预算，增加按贡献懒加载、空闲 Worker 回收以及重型任务取消；避免盲目增加常驻服务。
- [ ] 诊断区分安装版本、实际运行修订、SDK 不兼容、权限拒绝、熔断和自动回滚，且不记录私密书内容或明文秘密。

### P3：验证生态扩展

- [ ] 先用现有外部词典、笔记导出契约编写独立仓库样例，验证不依赖 Plip 内部路径即可打包与运行。
- [ ] 研究主题、语言包的无脚本资源化；根据实际需求决定是否新增声明式包格式。
- [ ] 在 P0/P1 验收后再推出第三方 Feature 发布流程、社区模板和市场审核策略。

## 六、平台与发行边界

维持当前支持矩阵：Desktop / Android 侧载 / 非 App Store iOS 支持两类外部包；Web 运行 Source 插件及内置 Notes/AI；商店渠道静态裁剪外部代码加载。后续渠道能力仍以实际发行规范和审核结果为准。

参考：[Tauri 安全模型](https://v2.tauri.app/security/)、[Tauri Capability](https://v2.tauri.app/security/capabilities/)、[VS Code Extension Host](https://code.visualstudio.com/api/advanced-topics/extension-host)、[MDN Worker 的 CSP 约束](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Content-Security-Policy#csp_in_workers)、[Apple App Review Guidelines 2.5.2 / 4.7](https://developer.apple.com/app-store/review/guidelines/)。这些架构参考用于比较运行边界，不保证 Plip 获得特定应用商店批准。

## 七、评审验证记录

- 2026-12-28 当前工作区：`pnpm test` 176 项通过，`pnpm typecheck` 通过。
- 本次仅进行源码和现有文档评审；没有重新运行 Rust 原生测试、全渠道构建或真实设备恶意插件隔离/性能测试。自动化测试通过不能证明全部待优化安全边界已满足。
- 本路线用于排序后续开发任务。待实施项完成后须更新开发指南、共享契约测试及各渠道验收记录。

### 2026-12-30 实施进展更新

- **插件信任记录与回滚能力加固**：[plugin_host.rs](../../src-tauri/src/plugin_host.rs) 落地 `.plip-trust.json` 持久化信任记录、发布者连续性校验、已安装文件摘要复检，并在更新时保留经验证的 `.prev/` 回滚快照与 `plugin_has_rollback` / `plugin_rollback` 恢复命令；[plugin_secrets.rs](../../src-tauri/src/plugin_secrets.rs) 统一通过按插件隔离的 AES-256-GCM 凭据库管理认证会话，彻底移除独立 `youtube-cookies.txt` 旧路径。
- **新增可选本地 MCP Server**：新增 [mcp_server.rs](../../src-tauri/src/mcp_server.rs)（默认关闭，仅由宿主显式启停：`mcp_server_status` / `mcp_server_start` / `mcp_server_stop`），在 `127.0.0.1:<port>` 提供 Streamable HTTP JSON-RPC 2.0（`2025-03-26`、`POST /mcp` 与非敏感 `GET /health`）；强制校验 `Host`（防 DNS 重绑定）、拒绝携带 `Origin` 请求（`403`）、使用每次启动生成的 32 字节随机十六进制 Bearer Token 做常量时间鉴权（`401`），并限制请求体上限 `256 KiB` 与 `10s` 超时。全部 SQLite 查询强制硬过滤私密书（`COALESCE(json_extract(b.data, '$.isPrivate'), 0) != 1`），不暴露 `kv` 密钥或私密书架；默认仅暴露 4 个只读工具与 `plip://library` / `plip://book/<book_id>/toc` 资源，仅在显式开启 `allowWrites` 时才暴露并执行带逐字原文校验的 `create_reading_note`。
- **外部 AI Skill 与安全边界对齐**：更新 [skills/plip/SKILL.md](../../skills/plip/SKILL.md)，补充本地 MCP Server 优先接入说明、修正 AI 任务输入框标签与当前 UI 一致，并移除已废弃的 `youtube-cookies.txt` / `scripts/sync-plip-youtube-cookies.mjs` 指引，改为引导通过 Plip 内置 WebView 登录或设置页加密凭据导入刷新 `plip.youtube` 会话。
- **跨平台安全沙箱、声明式 UI 与多端构建加固（`plip.ai` 1.0.16）**：
  - [sandboxRunner.ts](../../src/core/plugins/sandboxRunner.ts) 与 [sesLockdownLoader.ts](../../src/core/plugins/sesLockdownLoader.ts) 落地 **Agoric SES（`lockdown()` + `Compartment` + `harden()`）** 双层隔离（严格仅在插件 Worker 内执行，App Store 构建静态裁剪至 0 字节，并兼容严格 CSP 下的内置严格工厂降级）。
  - 新增 [declarativeUi.ts](../../src/core/plugins/declarativeUi.ts)（Zod v4 严格校验、`https://` 公网 URL 校验、树深 ≤ 5 与节点数 ≤ 40 上限）与 [DeclarativeUiRenderer.tsx](../../src/components/common/DeclarativeUiRenderer.tsx)，通过 `@plip-host/sdk`（[hostSdk.ts](../../src/core/plugins/hostSdk.ts)）统一暴露给 AI Markdown（```` ```plip-ui ````）及未来第三方声明式插件 UI。
  - 修复 iOS App Store（`aarch64-apple-ios --features app-store`）在 [local_asr/mod.rs](../../src-tauri/src/local_asr/mod.rs) 中的空枚举编译阻断并清零编译告警。
- **P2 第三方沙箱声明式 UI、控制台与离线向量引擎（`plip.ai` 1.0.18 / `plip.notes` 1.0.13）**：
  - **沙箱第三方声明式 UI 与知识源协议**：[plugin_host.rs](../../src-tauri/src/plugin_host.rs)、[sourceProtocol.ts](../../src/core/plugins/sourceProtocol.ts)、[pluginRuntime.ts](../../src/core/plugins/pluginRuntime.ts) 与 [agentSourcePlugins.ts](../../src/lib/native/agentSourcePlugins.ts) 新增 `'declarative-ui'` 与 `'knowledge-source'` Source 能力，支持运行在 Agoric SES 沙箱中的第三方 `.plipx` 经宿主 Zod v4 校验返回 `PlipUiSpec` 卡片及公开知识片段（自动汇入 `search_knowledge_providers`），并在 `PluginRuntimeMetrics` 暴露实时 SES 隔离遥测。
  - **本地 MCP 控制台与插件自愈 UI**：[AgentSettingsFields.tsx](../../src/components/profile/AgentSettingsFields.tsx) 在桌面非商店版提供本地 MCP 一键启停、只读/写笔记开关与客户端 JSON 配置复制；[PluginManagerSection.tsx](../../src/components/profile/PluginManagerSection.tsx) 与 [PluginDiagnosticsDrawer.tsx](../../src/components/profile/PluginDiagnosticsDrawer.tsx) 落地 `.prev/` 一键回滚、崩溃循环安全模式恢复与 SES 隔离状态展示。
  - **桌面端本地 GGUF 向量推理引擎**：新增 [local_embed.rs](../../src-tauri/src/local_embed.rs) 与 [localEmbed.ts](../../src/lib/native/localEmbed.ts)，复用既有 `llama-server` 基础设施提供回环 `/v1/embeddings`（L2 归一化、16 条分批与 2 分钟空闲自动回收），移动端与 App Store 零告警降级。
- **全量插件化深层优化落地（`plip.ai` 1.0.19 / `plip.notes` 1.0.14）**：
  - **宿主 SDK 彻底收敛**：新增纯 TS 核 [hostSdkCore.ts](../../src/core/plugins/hostSdkCore.ts) 与懒加载 AI 子契约 [hostAiSdk.ts](../../src/core/plugins/hostAiSdk.ts)（`@plip-host/sdk/ai`）；`plip.ai` 外部依赖从 **43 项（36 项 `@plip-host/src/*`）收敛至 8 项标准契约（0 遗留内部路径）**，[featureHostBridge.ts](../../src/lib/native/featureHostBridge.ts) 彻底清零历史内部路径兼容表，[build-feature-plugins.mjs](../../scripts/build-feature-plugins.mjs) 移除 `ai` 豁免。
  - **微内核硬编码清空与首屏瘦身**：[App.tsx](../../src/App.tsx) 移除 `PlipAgentDrawer` 直接引用并统一经通用 `host.overlay` 插槽渲染；[ReaderView.tsx](../../src/components/reader/ReaderView.tsx) 改为按 `reader.drawer` 的声明式 `panels` 元数据解析抽屉；拆出 [translationEvents.ts](../../src/lib/ai/translationEvents.ts) 并清理冗余动态导入，消除全部 `[INEFFECTIVE_DYNAMIC_IMPORT]` 告警且主包缩减约 ~98 KB。
  - **零脚本声明式资源 `.plipx` 包与验证 CLI**：[resourcePack.ts](../../src/core/plugins/resourcePack.ts) 与 [plugin_host.rs](../../src-tauri/src/plugin_host.rs) 双端支持 `kind: 'resource'`（主题 / 语言 / 提示词模板，硬禁一切 JS/WASM/HTML 与 CSS 注入）；新增开发者验证工具 [verify-plugin.mjs](../../scripts/verify-plugin.mjs) 与两个独立参考样例（`examples/plip-plugin-study-companion/`、`examples/plip-resource-sepia-pack/`）。
  - **实战闭环接通**：[agentEngine.ts](../../src/plugins/ai/agentEngine.ts) 接入 `render_plugin_card` 工具、新增通用 [PluginDeclarativeCardHost.tsx](../../src/components/common/PluginDeclarativeCardHost.tsx)、[ragService.ts](../../src/plugins/ai/ragService.ts) & [KnowledgeBaseSettings.tsx](../../src/plugins/ai/components/KnowledgeBaseSettings.tsx) 接通 `local-gguf` 离线向量入库与 Orama 实况统计、[PlipAgentDrawer.tsx](../../src/plugins/ai/components/PlipAgentDrawer.tsx) 接通高风险内联审批卡（[AgentApprovalCard.tsx](../../src/plugins/ai/components/AgentApprovalCard.tsx)）与断点续跑条。
- **未勾选边界说明**：上述 P0–P3 验收勾选框仍涵盖真实设备 WebView 逃逸测试、社区市场审核策略及跨机型端侧性能实测等剩余子项，待对应实机验收通过后再逐项勾选。
