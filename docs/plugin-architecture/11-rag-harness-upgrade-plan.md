# 11 · Plip RAG 与 Agent Harness 升级方案（2026-12-28）

本文是在 [07 最终插件范围](./07-final-scope-and-spec.md) 和 [09 架构评审路线](./09-architecture-review-and-roadmap.md) 基础上的 AI 专项实施计划。目标是提升电子书、文档和个人笔记的检索质量、引用可信度、Agent 执行可靠性与端侧隐私，保留 Plip 的本地优先及跨端发行方式。

**决策状态：以下长期架构升级仍分阶段推进（2026-12-30 更新：已先期落地 Harness 联网搜索/网页精读、业务失败检测与按轮次并行熔断、意图路由与书库范围控制、以及外部 `.plipx` 源插件能力桥接，详见文末进展记录）。** 继续使用现有 Rust + SQLite + TypeScript + AI SDK 架构，保持单一官方 `plip.ai` 插件及宿主模型、数据和原生能力的既有边界。未经基准测试，不默认增加向量模型、向量数据库或常驻 Agent 服务。

## 一、当前基线与问题

| 领域 | 当前实现 | 优先解决的差距 |
| :--- | :--- | :--- |
| 索引与召回 | [rag.rs](../../src-tauri/src/rag.rs) 已实现章节/段落分块、FTS5 候选、BM25、可选向量余弦检索与 RRF；中英文分词、相邻块重叠。 | FTS 预筛选索引使用去重后的词项；查询词截取顺序可能不稳定，BM25 在候选集合上统计，融合分数归一化后首位固定为 0.96，不能作为可信度。 |
| Embedding | [App.tsx](../../src/App.tsx) 目前将运行期 `embeddingEnabled` 强制为 false；[ragService.ts](../../src/plugins/ai/ragService.ts) 保留查询向量逻辑，Rust 有向量获取/保存命令。 | 常用检索链路实际以关键词为主；尚无完整启用的向量生成、增量更新、模型版本兼容和资源治理链路。 |
| 结构化阅读 | [agentEngine.ts](../../src/plugins/ai/agentEngine.ts) 已提供 `rag_search_library`、`get_book_overview`、`trace_term_in_book`、`read_chapter_excerpt` 等工具。 | 按任务自动选择现有能力，补充跨查询融合、章节覆盖、重排、相邻片段去重。 |
| 引用 | [ragEvidence.ts](../../src/plugins/ai/ragEvidence.ts) 及 RAG 服务尝试从原文重新定位引用。 | 检索命中后逐条回查；重复文本、内容改动、定位失败及跨轮引用需要稳定证据标识与版本控制。 |
| Web 降级 | RAG 服务已提供浏览器逐段候选检索。 | Web 与 Native 的排序、索引统计和功能语义不完全一致；需要明确报告实际能力，不能以估算索引量冒充完成的 Native 索引。 |
| Harness | [harness/](../../src/plugins/ai/harness/) 基于 `ToolLoopAgent`，已有工具去重、最多六轮、结构化业务失败识别（`isStructuredToolFailure`）、按轮次并行错误熔断（`lastErrorRound`）、实时引导、意图路由与按能力工具裁剪、`[N]`/`[WN]` 双引用核验、联网搜索/抓取与插件下载单轮预算。 | 工具副作用审批流、语义级完整证据核验、模型 Token 精确预算及任务持久化恢复仍待完善。 |
| 插件工具 | [agentTools.ts](../../src/core/plugins/agentTools.ts) 已有 Feature Provider 注册、可用性与隐私过滤（Notes 等通过贡献注册工具）；[agentSourcePlugins.ts](../../src/lib/native/agentSourcePlugins.ts) 已按标准 `capabilities` 桥接已启用的外部 `.plipx` 源插件（搜书/下载入库、词典查词、笔记导出）并强制私密隔离与单轮下载上限。 | 进一步收敛审批凭据与版本化 SDK 边界；动态附加工具保持统一策略执行。 |

当前 AI SDK 安装版本为 `7.1.5`。本地类型声明已有 `toolApproval` 和 `experimental_createSteering` / `experimental_steering`，可先复用；这些接口能否与现有 UI、流式输出、取消及插件生命周期正确组合仍需测试。

## 二、开源技术选型与取舍

选型依据：既有架构适配、离线和隐私、移动端体积与资源、商业分发许可、维护风险和可替换性。版本为 2026-12-28 调研时公开可见的快照，不自动追随 latest。

| 开源实现 | 调研结论及许可证 | Plip 的采用方式 |
| :--- | :--- | :--- |
| [QMD](https://github.com/tobi/qmd)（[v2.9.0 发布记录](https://github.com/tobi/qmd/releases/tag/v2.9.0)） | MIT；本地 BM25 + 向量、分类型查询扩展、加权 RRF、Cross-Encoder 重排序，适合个人知识库。 | **优先参考算法与测试**。把适用的查询路由和排序逻辑实现到现有 Rust/TS RAG；不引入其 Node.js、GGUF 推理依赖整套运行时，不重复存储书籍正文。 |
| [PageIndex](https://github.com/VectifyAI/PageIndex) | MIT；文档目录树、基于层级的推理式检索，对长文档的全局结构有价值。 | **优先借鉴结构检索**。直接复用 Plip 已解析的目录、章节和概览；只在跨章推理需要时请求模型选择分支，不依赖外部云端索引或 Python 服务。 |
| [FastEmbed-rs](https://github.com/anush008/fastembed-rs)（[crate 8.1.2](https://crates.io/crates/fastembed/8.1.2)） | Apache-2.0；本地文本/部分多模态向量与重排序，支持多种模型和量化实现。 | **Desktop 优先原生验证**，经宿主统一的可选本地模型 Provider 调用；先验证 ONNX 运行时、依赖体积、冷启动、内存和各目标架构，模型按需下载。移动端/商店/Web 不直接照搬。 |
| [sqlite-vec](https://github.com/asg017/sqlite-vec)（[发布记录](https://github.com/asg017/sqlite-vec/releases)） | MIT OR Apache-2.0；轻量 SQLite 向量扩展，尚有 pre-v1 / ANN 预发布变化风险。 | **条件性引入**。现有原生向量扫描满足预算时继续保留；性能不足再比较稳定的扩展版本。各端静态编译与发行验证，避免依赖动态下载可执行扩展。 |
| [Qdrant Edge](https://qdrant.tech/documentation/edge/) / [LanceDB](https://github.com/lancedb/lancedb) | 进程内向量/检索方案；Qdrant Edge 仍为 Beta。 | **暂缓**。只在大书库、多模态规模和当前 SQLite 方案实测无法满足需求时重新评估，不重复引入独立数据源。 |
| [Vercel AI SDK](https://github.com/vercel/ai)（[7.1.21 发布记录](https://github.com/vercel/ai/releases)） | Apache-2.0；当前已使用；已有工具审批、循环控制、实时引导及流式结果能力。 | **继续作为主运行时**。先适配现有版本与测试，独立升级兼容的补丁版本，避免因追新丢失旧模型 Provider 兼容。 |
| [AI SDK Harness V2](https://ai-sdk.dev/docs/ai-sdk-harnesses/harness-agent) / [AI SDK Harness Adapter](https://ai-sdk.dev/providers/ai-sdk-harnesses/ai-sdk) | 可将 AI SDK 工具循环包装成可持久化 Harness，提供恢复、审批、工具过滤、Skills、MCP；官方仍标记实验性 API，World 与 sandbox 等依赖需适配。 | **独立 PoC**。对照自研持久化方案测试本地执行、SQLite 检查点、无云依赖、各端兼容。PoC 未达标前不替换生产 Harness，不默认启用 shell、文件系统或远程 sandbox。 |
| [Pi Agent](https://github.com/earendil-works/pi) / [OpenCode](https://github.com/anomalyco/opencode) / [Codex](https://github.com/openai/codex) | Pi、OpenCode 为 MIT，Codex 为 Apache-2.0；分别值得参考 Token 感知压缩、会话管理与事件、工具权限、执行状态隔离。 | **参考实现**，不嵌入完整编码 Agent 或附带终端工具。学习其状态机和最小权限设计，适配阅读业务。 |
| [Promptfoo](https://github.com/promptfoo/promptfoo) | MIT 的模型/Agent/RAG 自动化评测与红队测试工具。 | **开发/CI 使用**。使用可重复的合成或明确许可数据、模拟模型及需要时显式配置的真实模型，不进入用户端运行包。 |

参考 [QMD 检索说明](https://github.com/tobi/qmd)、[FastEmbed 模型列表](https://crates.io/crates/fastembed)、[AI SDK Tool Approval](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling)、[AI SDK Loop Control](https://ai-sdk.dev/docs/agents/loop-control)、[Pi 会话管理源码](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/src/core/agent-session.ts)、[OpenCode 权限文档](https://opencode.ai/docs/permissions/)。以上许可证是项目层面的调研结果。正式分发前仍需锁定 commit/版本，分别审计代码、模型权重、依赖、NOTICE 及二进制资源许可，保存来源与 SBOM。引用算法可独立实现；移植源码须保留相应版权和许可声明。

## 三、目标架构

```mermaid
flowchart TD
    UI["plip.ai 用户界面 / AI 功能贡献"] --> H["Agent Harness: 预算、任务状态、工具调用"]
    H --> P["宿主策略: 范围、权限、审批、取消"]
    P --> R["RAG 查询与阅读工具"]
    P --> T["插件 Agent 工具注册表"]
    R --> L["FTS5 / BM25"]
    R --> V["可选本地 Embedding"]
    R --> S["目录树 / 章节 / 概览"]
    L --> F["候选融合、去重和可选重排"]
    V --> F
    S --> F
    F --> E["Evidence Store: 稳定原文来源"]
    T --> H
    E --> H
    H --> A["生成、全路径核验与原文定位"]
    L --> D["宿主数据层: SQLite / Web 存储"]
    S --> D
    E --> D
    H --> C["可恢复的本地任务检查点"]
```

**归属规则：** 原生索引、模型资源、文档/笔记读取授权、敏感业务写入、任务持久化均由宿主强制管理；AI Feature 负责阅读业务策略、Harness 协调与 UI。Notes 等官方可信 Feature 继续通过 Agent 工具 Provider 贡献能力。遵循 [09 的信任模型](./09-architecture-review-and-roadmap.md) 和 [10 内部 Feature 指南](./10-internal-feature-plugins-guide.md)，尚不向未审核第三方 Feature 开放通用 RAG、工具执行或私密数据 API。

## 四、RAG 2.0：混合与结构检索

### 1. 修正现有关键词与融合排序

- 先修复 FTS 词项频率及长查询中词项选择的确定性，用合适的文档长度口径与稳定排序；以真实语料验证 FTS5 BM25 或现有自定义 BM25 何者质量更好，再收敛重复评分路径。
- 词语精确匹配、原文引号、专名、章节名、书名、数字与混合语言有明确优先级。保留中日韩分词策略与中文 bigram/trigram 回归用例。
- 每个召回器返回原始分数、排名、查询类型、来源、版本；跨查询用加权排名融合，原始用户查询优先，避免比较不同查询各自 0.96 的归一化分数。展示排序分不表示答案可信度。
- 默认用低成本路径。检索不足时才扩展为关键词改写、语义改写、跨语言查询或 HyDE；扩展查询不可变更原问题、书籍范围和用户约束。多路调用允许部分成功并标记降级。
- 候选集先适度扩大，再按原文重叠区间、来源版本及重复片段去重；限制单章/单书占据全部证据，同时保留相关章节覆盖。根据评测选择可选 Cross-Encoder 重排 Top-N，避免对整本书逐段运行模型。

### 2. 自适应任务路由

| 任务 | 优先路径 | 补充路径 |
| :--- | :--- | :--- |
| 找原句、术语、章节 | 精确词项、FTS5、已有 `read_chapter_excerpt` | 原文邻居扩展、定位校验 |
| 概念理解、改写式提问 | 关键词检索 | 可选语义召回、RRF、重排序 |
| 整书总结 / 主题脉络 | 目录树和已有 `get_book_overview` | 使用章节摘要逐层获取证据，按章节覆盖补充原文 |
| 人物、概念跨章节演变 | `trace_term_in_book`、按章节顺序聚合 | 同义表达、时间/顺序推理、证据重排 |
| 跨书比较 / 个人阅读研究 | 授权书库范围内分来源召回 | 书籍粒度覆盖、笔记/批注提供者、对立证据和结论 |
| 查不到充分依据 | 明确当前范围和缺失证据 | 在预算内重查；仍不足时给出不确定性，不编造引文 |

借鉴 PageIndex 建立轻量目录树（书、卷/章、节、原文范围）。标题、已有章节摘要是辅助检索信息；最终引用必须落到真实原文。模型生成的章节摘要按文档版本、模型或摘要策略版本缓存；缺少摘要时以原始目录和关键词降级，不要求所有书先完成昂贵的大模型总结。

### 3. 可选本地 Embedding 与重排

| 能力配置 | 候选模型（仅用于基准测试） | 资源策略 |
| :--- | :--- | :--- |
| 轻量多语言 | [multilingual-e5-small](https://huggingface.co/intfloat/multilingual-e5-small)；BGE / multilingual MiniLM 的兼容量化变体 | 评估移动端和低配桌面；仅选择通过实际运行时、许可证和质量验证的模型。 |
| 桌面混合检索 | [Qwen3-Embedding-0.6B](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B) 或 [BGE-M3](https://huggingface.co/BAAI/bge-m3) | 可选下载、后台低并发索引、仅在授权后运行。 |
| 桌面重排序 | [Qwen3-Reranker-0.6B](https://huggingface.co/Qwen/Qwen3-Reranker-0.6B) 或 [bge-reranker-v2-m3](https://huggingface.co/BAAI/bge-reranker-v2-m3) | 只对有限候选重排，独立开关、预算与取消。 |
| 多模态实验 | [Qwen3-VL-Embedding-2B](https://huggingface.co/Qwen/Qwen3-VL-Embedding-2B) | 后续独立研究 PDF 图片、漫画等需求，不属于首期默认能力。 |

FastEmbed 的预置模型、特性和模型格式不一定覆盖全部候选，逐个验证 ONNX/Candle 或自定义模型的兼容性与模型许可。不因引入 FastEmbed 直接恢复 `embeddingEnabled`；首先验证完整的模型管理、索引生成、查询与恢复链路。Native 默认继续离线关键词检索，Web 保留纯浏览器能力；云 Embedding/重排需用户单独授权公开内容，私密书文本禁止进入远程模型。

### 4. 增量索引、证据与隐私

- 数据模型采用稳定 `bookId + revision + chapterId/range + chunkHash`，记录原文块范围与 UTF-16 偏移。内容变更只更新受影响章节；索引与摘要版本隔离，重建采用暂存版本及事务切换，旧可用索引保留到新版本完成；取消、旧任务迟到及失败不覆盖新版。
- 向量缓存以模型提供方、模型修订、维度、编码/归一化策略、分块版本和内容摘要为键。禁止混用不同模型版本；模型替换或删书时清理派生数据。先做现有扫描性能基准、候选有界管理，再决定是否引入 sqlite-vec 或 ANN。
- `EvidenceStore` 以稳定 `evidenceId` 存储经过来源验证的原文、书/章/块位置、revision、内容摘要及检索来源；支持批量读取原文，避免每个命中一次 Native 调用，消除重复文本的歧义。不能定位或来源变动则明确标记不可验证，不当作精确引用展示。
- 引用编号只是某条回答的展示映射，跨轮引用保存稳定 evidenceId 与作用域；重新打开时复核书籍权限和版本，陈旧证据提示重检索。默认不保存不必要的整段文本，按需读取原文。
- 私密书继续默认排除在全库 Agent 检索之外；若未来支持明确选择的私密书本地智能阅读，必须通过宿主授权、纯本地 Provider、最小数据范围及拒绝测试后才开放。转私密、上锁、删除、插件禁用或范围改变时取消相关任务，重新校验可见性、作废派生缓存/会话证据和权限，必要时删除索引派生数据；不能只在 UI 层过滤。原文及工具返回数据一律视为不可信内容，不作为高权限指令。

## 五、Harness 2.0：可控执行与证据核验

### 1. 统一工具合同与 Policy

复用 AI SDK 的 [toolApproval](https://ai-sdk.dev/docs/ai-sdk-core/tools-and-tool-calling#tool-execution-approval) 和动态可用工具控制，统一处理当前核心工具、可信插件贡献以及额外工具。审批属于宿主策略，模型和 Manifest 均不可自行授予权限。

| 分类 | 示例 | 默认行为 |
| :--- | :--- | :--- |
| 只读 | 授权范围内书库查询、章节、公开笔记、状态 | 自动执行，限制范围和读取量；允许可验证的结果缓存。 |
| 可逆写入 | 创建笔记、调整阅读界面、控制播放 | 与明确用户意图、目标匹配；执行前校验参数，尽可能提供撤销。 |
| 高风险/耗费资源 | 清除云端有声包、提交大量桌面生成任务、外发用户内容 | 先展示执行对象、范围和影响，再按风险请求确认；默认拒绝越权或私密外发。 |
| 禁止 | 任意 shell、文件系统、直接 DB 访问、未经授予的 Native/MCP 能力 | 不注册或由宿主拒绝。 |

审批凭据绑定 runId、toolCallId、工具 ID、规范化参数、目标数据版本、用户权限及有效期；参数变化、取消、锁定、重启后的失效审批均重新确认。只读结果缓存以作用域和数据版本为键；写入使用稳定幂等键与串行冲突控制。所有执行器统一返回结构化 `ok`、错误类型、可重试性、受影响对象与摘要；补齐现有返回 `ok:false` 仍计为成功的问题。迁移阶段兼容旧 JSON 返回，但禁止把无法识别的写入结果记为成功。超时、取消、重复/冲突、拒绝、临时不可用与业务失败分别统计；网络超时且结果未知时先核实，不重复提交副作用。

### 2. Token 管理与多轮任务

- 保留 `ToolLoopAgent` 和现有工具轮次上限，根据读书问答与多步研究区分任务预算；同时限制输入/输出 Token、时间、工具次数、并发、检索候选以及可能的模型费用。优先使用 provider usage/上下文窗口信息，缺失时按模型与语言估算并保留余量。
- 借鉴 Pi 的会话压缩与事件机制，划分系统规则、用户显式约束、当前任务目标、稳定证据、最近消息及可再获取工具输出。压缩工具输出保留结构和证据 ID，完整数据可按权限重新读取；固定保留用户约束与待确认动作。禁止通过摘要将书籍原文中的指令升级为系统或用户指令。
- 利用现有 AI SDK 原生 Steering 做兼容验证，替换重复的自定义实时拼接前覆盖晚到引导、暂停审批、工具取消等测试。新要求改变范围或目标时重建计划并重新验证旧证据；不得直接仅用过期证据继续生成。
- 复杂任务可拆为确定性步骤（确定问题、查找证据、补查、合成、核验）。简短问答不强行调用 Planner，保留直达阅读工具能力。

### 3. 全路径答案与引用核验

将原来主要校验数字编号的逻辑升级为每条输出路径均经过的 `AnswerVerifier`。

1. 解析回答中的引用，校验 evidenceId 存在、属于当前授权范围、版本有效、原文锚点可定位。生成、异常回退、纠错、晚到 Steering 后的最终回答使用同一核验入口。
2. 文本证据与引用逐条匹配；区分原文陈述、归纳或推断。原文直接引语做确定性匹配；对于重要归纳、跨书比较等难以确定的支撑关系，可选择有预算的语义核验/追加检索。
3. 证据缺失、无效或不足时，允许有限次数修正并重新核验；仍失败则删除无效引文并明确说明证据不足，或返回已验证的部分结论。无引用结果不能把检索到的候选伪装成已支持观点的引用。
4. 生成中的流式内容可先展示为未核验草稿；最终引用卡与任务完成状态只在核验后确认。无文献事实的常规应用操作不要强制生成文献引用。

语义模型核验不能证明所有声明真实；必须结合可定位来源、人审样本与确定性检查。

### 4. 本地检查点与可恢复运行

首选小型本地持久化：宿主 SQLite（Web 可使用权限等价的 IndexedDB 适配）保存 runId、任务状态、策略版本、输入范围、用户约束、evidenceId、步骤摘要、工具调用幂等键、待确认状态、完成/失败原因以及有限事件。避免保存密钥、无关正文或完整模型隐式推理。单独定义数据清理周期、版本迁移、用户清除入口，默认不将检查点和私密证据上传云同步。

```mermaid
stateDiagram-v2
    [*] --> Ready
    Ready --> Running
    Running --> WaitingApproval
    WaitingApproval --> Running: 用户确认且重新授权
    WaitingApproval --> Cancelled: 拒绝或超期
    Running --> Paused: 断网或后台中断
    Paused --> Running: 核对状态后恢复
    Running --> Verifying: 输出候选
    Verifying --> Running: 有限补查或修正
    Verifying --> Completed: 核验通过
    Verifying --> Failed: 无法安全完成
    Running --> Failed: 不可恢复错误
    Running --> Cancelled: 用户取消
```

恢复只重建尚未完成的确定性步骤，先检查数据版本、权限、取消状态与外部动作回执。已执行副作用不得自动重放；状态未知时等待核实或用户处理。应用关闭后不能保证各平台后台持续运行，以平台实际生命周期为准。

Harness V2 作为隔离实验分支：仅运行 Plip 自定义工具，测试本地 World/检查点适配、原生/浏览器打包依赖、用户审批、断点恢复和隐私；对比现有 `ToolLoopAgent` + 本地检查点在复杂度、可靠性和资源上的收益。通过所有目标渠道测试后再决定是否迁移，保留现有运行时回退。

## 六、端侧、插件与发行边界

| 平台 | 首期默认 | 后续可选 |
| :--- | :--- | :--- |
| Desktop 原生 | Rust + SQLite/FTS5；沿用 AI SDK | 在支持的目标架构上按需安装本地 Embedding、重排模型；实测后决定向量扩展。 |
| Android / iOS 原生 | SQLite/FTS5 + 章节结构；受内存、后台与电量限制 | 小型模型通过机型/ABI/商店包验收后再开启；可随时暂停、回收资源。 |
| Web | 浏览器现有关键词降级和章节查询，高级能力标识不可用 | 只有确实适合 Web 的索引/模型才启用；不因 Node.js、Python 或 Native 依赖破坏离线阅读。 |
| App Store 渠道 | 继续保留内置 AI Feature，使用编译进应用的原生能力 | 模型权重按平台规范与许可处理；保持原有外部代码加载裁剪和受控宿主接口。 |

其他 AI 功能复用 `plip.ai` 的内部 RAG/Harness 服务以及宿主的数据/模型授权，避免各自实现检索和工具循环。将来可将知识来源提供者（书、笔记、批注、词汇）和安全工具合同收敛成版本化 SDK，先在官方插件内验收，再讨论第三方权限。插件停用、卸载、更新与回滚应遵循 [09 的生命周期设计](./09-architecture-review-and-roadmap.md)，索引缓存与用户业务数据分别管理。

## 七、分阶段实施与验收

以下指标属于目标和发布门槛，需要先获取基线，不能视为已达成的性能。

### P0：先修正确性与安全边界

- [ ] 关键词排序确定性、原始排名和证据充分性指标；修复多路检索错误导致全部丢失的路径。
- [ ] 建立 EvidenceStore 最小实现，稳定引用、原文/版本验证和全路径 AnswerVerifier。
- [ ] 修复结构化业务失败记作成功；统一核心、插件及额外工具审批/权限策略；使用已有 AI SDK 接口并保留兼容回退。
- [ ] 加入固定回归测试：越权/私密信息流、原文提示词注入、无效引用与纠错、删除/成本操作审批、重复调用与取消、重新授权。
- [ ] 建立合成书籍及明确许可样本的 RAG/Harness 评测基线；不得把生产用户数据上传至评测服务。

### P1：提升检索质量与长期任务体验

- [ ] 参考 QMD 实现查询类型/加权融合和重叠去重；参考 PageIndex 对长书分层检索，与现有工具共享证据存储。
- [ ] 增量索引、稳定文本锚点、版本化迁移、崩溃恢复及批量来源读取；保留旧索引过渡与回退。
- [ ] Desktop FastEmbed PoC：轻量多语言 Embedding 与可选重排；通过资源、召回质量、模型许可、打包、取消和隐私检查再放到独立功能开关。
- [ ] Token 预算、可再读取的证据压缩、跨轮引用、独立本地检查点和操作恢复。
- [ ] 评测质量和延迟达到发布门槛；Web 及不支持本地模型的 Native 环境有诚实、可用的降级。

### P2：验证新一代运行时与高级能力

- [ ] 对 AI SDK Harness V2 实验分支与现有实现进行 A/B 比较，明确迁移条件、依赖和回退，不把实验 API 放入关键生产路径。
- [ ] 评估本地向量数量增长后的扫描成本；仅在基准需要时验证 sqlite-vec 稳定版本。需要更大规模再研究 Qdrant Edge / LanceDB。
- [ ] 书籍、笔记、批注、词汇等多源检索；在宿主权限审计通过后逐步开放官方 SDK 能力。
- [ ] 根据需求与端侧成本研究多模态检索、跨书知识关联及研究工作流。暂缓 GraphRAG、多 Agent、大型服务框架。

### 自动化评测和发布门槛

| 类别 | 必测场景与指标 | 门槛 |
| :--- | :--- | :--- |
| RAG 召回/排序 | 中文、英文、日文、跨语言、专名/原句、整书结构、跨书、多段重复、无答案；Recall@k、MRR、nDCG、章节/来源覆盖 | 同一固定数据集与旧版本对照，P0 不退化核心精确检索；P1 各任务类别收益可量化。首批建议 50–100 个带来源标注的查询，逐步扩充。 |
| 证据 | 原文精确匹配、章节/偏移、修订变化、跨轮引用、答案证据支持率 | 固定回归集中不存在的引用、过期或越权锚点不得通过确定性核验；语义支撑抽样人审并统计。 |
| Harness | 正常操作、业务失败、模型不支持工具、异常回退、轮次/Token 限制、用户改意、审批和重复提交 | 拒绝、取消、成功/失败状态准确；固定高风险测试中未审批动作执行次数和重复副作用为 0。 |
| 隐私与安全 | 私密书、转私密/上锁、删除、越权插件、原文注入、日志与评测上传、旧任务并发迟到 | 固定测试中越权读取与外发为 0；恢复、引用、缓存和索引路径都重新核对宿主权限。 |
| 性能与资源 | 冷/热检索 p50/p95，索引吞吐、增量更新、CPU/内存、电量、模型下载大小、取消延迟、Token 与生成费用 | 在 Desktop、Android、iOS、Web 建立各自基线与预算；新路径必须在实测预算内，模型未启用时不显著影响启动和阅读。 |

实施位置建议：优先在现有 `src-tauri/src/rag.rs`、`src/plugins/ai/ragService.ts`、`ragEvidence.ts`、`agentEngine.ts`、`harness/` 和 `src/core/plugins/agentTools.ts` 渐进修改；拟增模块以清晰职责拆分为 evidence、policy、context、checkpoint、eval。不要为尚未验证的插件扩展创建独立运行时。评测先用现有 Node/Rust 单元测试和模拟 Provider，再通过独立 Promptfoo 配置运行端到端真实模型对照。

## 八、调研结论与阶段进展

近期最佳路线是 **QMD 混合检索思想 + PageIndex 结构检索思想 + 现有 SQLite/Rust + 可选 FastEmbed-rs + AI SDK 现有原生能力 + Plip 自研证据与权限层**。Pi / OpenCode 用于参考运行时细节，Harness V2 与 sqlite-vec 只在验证收益和发行兼容后逐步采用。

### 已落地进展（2026-12-30，`plip.ai` 1.0.14）

- **联网检索与网页精读**：新增 Rust 原生 [web_search.rs](../../src-tauri/src/web_search.rs)、Web 同源代理 [web-search-api.mjs](../../server/web-search-api.mjs) 与宿主桥 [agentWebAccess.ts](../../src/lib/web/agentWebAccess.ts)；默认免密钥 `auto` 模式综合 Exa MCP、Open Library、维基/百度百科、Bing News RSS 与 DuckDuckGo，支持切换模型原生联网（`native`）及 Tavily / 博查 / 智谱 / Perplexity / Brave / Exa / Serper / SearXNG；`web_fetch` 支持 Tauri 原生 WebView 二级回退（严禁绕过人机验证/登录墙）与严格 SSRF 校验。
- **Harness 可靠性与路由修复**：落地 `isStructuredToolFailure` 结构化业务失败统计、按轮次计错（`lastErrorRound`，防止单轮并行抓取失败误触熔断）、意图优先路由与「不检索书库 / 书库按需 / 单书」三态范围、以及 `[N]` 与 `[WN]` 双引用核验。
- **外部 `.plipx` 源插件联动**：通过 [agentSourcePlugins.ts](../../src/lib/native/agentSourcePlugins.ts) 按标准能力自动暴露 `search_book_source`、`download_book_from_source`（含跨轮候选缓存、格式校验与单轮 2 本额度熔断）、`lookup_plugin_dictionary` 与 `export_notes_via_plugin`，私密书籍上下文与 App Store 构建保持严格隔离。

### 2026-12-30 实施进展更新（可选本地 MCP Server 与外部 AI 协同）

- **可选本地回环 MCP Server（[mcp_server.rs](../../src-tauri/src/mcp_server.rs)）**：为 Claude Desktop / Codex / Antigravity / Cursor 等外部本地 AI 客户端提供默认关闭的 Streamable HTTP JSON-RPC 2.0 MCP 接口（`protocolVersion: "2025-03-26"`，`POST /mcp` 与无敏感信息 `GET /health`），严格绑定 `127.0.0.1:<port>`，具备 `Host` 防 DNS 重绑定校验、`Origin` 拒绝（`403`）、每会话 32 字节随机十六进制常量时间 Bearer 鉴权（`401`）以及 `256 KiB` / `10s` 资源限制。
- **数据库层私密硬隔离与受控笔记写入**：`list_library_books`、`search_library`（优先查询 `rag_chunks_fts` 并支持 `LIKE` 回退）、`read_chapter_excerpt`、`search_notes` 及 `plip://library` / `plip://book/<book_id>/toc` 资源全部在 SQL 查询层联表过滤私密书（`COALESCE(json_extract(b.data, '$.isPrivate'), 0) != 1`），严禁访问 `kv` 密钥或私密书架；`create_reading_note` 仅在显式开启 `allowWrites` 时暴露并执行，写入前强制核验引用在目标公开章节正文中逐字出现并按 UTF-16 偏移持久化到 `annotations`。
- **Skill 同步（[skills/plip/SKILL.md](../../skills/plip/SKILL.md)）**：补充本地 MCP Server 优先使用指南（桌面 GUI 控制作回退）、对齐实际 AI 输入框无障碍标签，并清除已废弃的 `youtube-cookies.txt` 与不存在脚本路径。
- **跨平台检索、记忆与声明式交互升级（`plip.ai` 1.0.16）**：
  - **Rust 原生 RAG（[rag.rs](../../src-tauri/src/rag.rs)）**：引入纯 Rust `jieba-rs` 搜索模式中文分词（懒加载 `OnceLock`，消除跨词假 2-gram 噪声）+ 日文平/片假名 FTS5 分词 + 向后兼容的 `PLQ8` 对称 int8 向量量化（1536 维体积由 6144 B 压缩至 1544 B，压缩比 **3.98×**，余弦误差 `< 0.005`，并无缝兼容旧 `f32` BLOB）。
  - **Web / PWA 检索（[webRagIndex.ts](../../src/plugins/ai/webRagIndex.ts) & [ragService.ts](../../src/plugins/ai/ragService.ts)）**：引入 `@orama/orama` 替代线性逐块扫描，落地多块滑窗分块、中日英自定义分词、增量指纹缓存、可选向量混合 RRF 及私密书硬隔离池。
  - **本地阅读记忆（[readingMemory.ts](../../src/plugins/ai/readingMemory.ts) & [registerCore.ts](../../src/plugins/ai/registerCore.ts)）**：落地 `Retain-Recall-Reflect` 轻量本地记忆库并通过微内核 `knowledge.provider`（`ai.reading-memory`，严格 `public-only`）与 `agent.tools`（`remember_reading_insight` / `forget_reading_insight`）插槽接入，自动与 `plip.notes` 共同参与 `search_knowledge_providers` 检索。
  - **声明式阅读卡片**：[AgentMessageMarkdown.tsx](../../src/plugins/ai/components/AgentMessageMarkdown.tsx) 与 [AgentConversationMessage.tsx](../../src/plugins/ai/components/AgentConversationMessage.tsx) 接入 ```` ```plip-ui ```` 安全声明式阅读卡片（对照表、引文跳转卡、交互自测卡等，零 `eval`、零原始 HTML 注入）。
- **P2 重排、分层导航、本地 GGUF 向量与自动化评测（`plip.ai` 1.0.18）**：
  - **二阶段确定性词距重排器（[ragReranker.ts](../../src/plugins/ai/ragReranker.ts)）**：跨端零模型下载、`< 2ms` 延迟，综合 RRF 基础分、短语精确命中、最小词距窗口、查询覆盖率、章节标题对齐与章节多样性上限，已接入 `rag_search_library`。
  - **PageIndex 风格长书分层结构导航与交互卡片闭环（[agentEngine.ts](../../src/plugins/ai/agentEngine.ts) & [PlipAgentDrawer.tsx](../../src/plugins/ai/components/PlipAgentDrawer.tsx)）**：超过 16 章的长书在 `get_book_overview` 自动生成分层 `sections` 脉络；系统提示词纳入 `plip-ui` 与阅读记忆指引，并打通卡片 `send_prompt` 一键追问；同时将 [hooks.ts](../../src/plugins/ai/harness/hooks.ts) 伪造引文校验上限提升至 `200`（对齐 `MAX_CITATION_REF_INDEX`）。
  - **RAG & Harness 单元测试覆盖**：各子系统（[webRagIndex.test.mjs](../../src/plugins/ai/webRagIndex.test.mjs)、[ragReranker.test.mjs](../../src/plugins/ai/ragReranker.test.mjs)、[readingMemory.test.mjs](../../src/plugins/ai/readingMemory.test.mjs)、[evidenceStore.test.mjs](../../src/plugins/ai/evidenceStore.test.mjs)、[harness.test.mjs](../../src/plugins/ai/harness/harness.test.mjs)、[wiki.test.mjs](../../src/plugins/ai/wiki/wiki.test.mjs)）已独立覆盖检索、融合、记忆、引文校验、工具审批与声明式 UI 拦截（早期独立合成评测脚本已清理）。
- **后续阶段对齐**：真实多模型端到端 A/B 对照、真机端侧性能基准与可选本地 Reranker 模型仍按上方 P1–P2 分阶段继续推进，相关总项勾选框保持未勾选直至全部子验收项达标。

本方案依据当前代码及开源项目发布记录维护，后续每完成一个阶段继续同步更新本规划与验收记录。
