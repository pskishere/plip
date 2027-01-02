# 10 · 一方受信任 Feature 插件与 UI 维护指南（内部参考）

> [!WARNING]
> **仅限仓库内一方 / 经审计的受信任插件开发（暂不对第三方开放）**
>
> 如 [09 · 插件化合理性评审与优化路线](./09-architecture-review-and-roadmap.md) 所述，`kind: "feature"` 插件当前通过 `new Function` 直接在主 WebView 宿主运行时中激活，且 `tauri.conf.json` 启用了 `withGlobalTauri: true` 与 `csp: null`，不构成独立安全沙箱。
> - 在 P0/P1 安全边界、签名身份持久化与领域 SDK 收敛完成前，**不面向第三方开放 Feature 插件发布流程**；
> - 本文记录的 `@plip-host/sdk`（API v1）、12 个扩展槽位、UI 原语与 `.plip-*` 宿主样式类名仅供维护 `plip.notes` / `plip.ai` 等一方插件参考，**不承诺作为对外长期稳定的公共 API**；
> - 如需编写对外分发的书源、媒体源、外部词典或笔记导出插件，请使用沙箱隔离的 [Plip 插件开发文档（Source Plugins）](../plugin-development/README.md)。

---

AI Feature 的检索、证据、工具执行与开源技术演进计划参见 [11 · RAG 与 Agent Harness 升级方案](./11-rag-harness-upgrade-plan.md)。该计划中的新接口均为待实施能力。

## 一、工作原理与目录规范

仓库内的一方功能插件 [`plip.notes`](../../src/plugins/notes/) 与 [`plip.ai`](../../src/plugins/ai/) 在非 App Store 原生端以独立 `.plipx` 包形式运行，在 Web 与 App Store 渠道则随内置模块运行，两者共用同一套注册逻辑（`registerCore.ts`）：

```text
src/plugins/<name>/
├── entry.tsx                   # 宿主唯一允许静态引用的内置入口（Web / App Store）
├── plugin.ts                   # 内置插件贡献清单（builtin.ts 汇总）
├── registerCore.ts             # 内置与独立包共享的槽位/i18n 注册逻辑
├── packageEntry.tsx            # 独立 .plipx 编译入口（导出 activate(ctx)）
├── components/                 # 插件内部 React 组件
├── i18n.ts                     # 插件隔离词表与注册
└── source-package/
    ├── manifest.json           # kind: "feature"
    ├── icon.svg                # 插件图标
    └── index.js                # scripts/build-feature-plugins.mjs 编译产物（单文件 CJS）
```

### 运行时加载与生命周期
1. **首次启动预装、自动升级与开发热重载**：
   - 在非 App Store 原生端，宿主首次启动从应用内置资源安装 `plip.notes` 与 `plip.ai`；后续主程序内置更高版本时自动升级；若用户手动卸载，宿主会记录其已初始化，后续启动不会重新安装。
   - 在 `pnpm app:dev` 开发模式下，修改官方 Feature 插件源码后会通过 Vite HMR 事件 `plip:feature-plugin-changed` 自动重新打包并热替换激活。
2. **受控 `require()` 模块桥接**：
   - 宿主经 [`src/lib/native/featureHostBridge.ts`](../../src/lib/native/featureHostBridge.ts) 提供模块白名单，共享单一 React 实例：
     - 稳定推荐入口：`@plip-host/sdk`
     - 对等运行时依赖：`@plip-host/react`、`@plip-host/react/jsx-runtime`、`@plip-host/react-dom`、`@plip-host/zod`
     - 仅当 `manifest.capabilities` 声明了 `ai-assistant` 或 `rag-knowledge` 时，按需懒加载 `@plip-host/ai` 与 AI 兼容模块（包括联网访问桥 `@plip-host/src/lib/web/agentWebAccess` 与外部源插件桥 `@plip-host/src/lib/native/agentSourcePlugins`）。
3. **自动生命周期释放**：
   - 宿主为每个 Feature 插件创建独立的 `PlipPluginContext` 传入 `activate(ctx)`；所有通过 `ctx` 注册的槽位、事件与 `ctx.onDispose()` 清理函数均被跟踪，在插件停用、更新、卸载或激活抛错时按 **LIFO（后进先出）** 顺序自动执行。

### `manifest.json` 约束（Feature 插件）
- `kind` 必须为 `"feature"`；
- `platforms` 声明原生端：`["desktop", "android", "ios"]`（Web 端不动态加载外部 Feature `.plipx`）；
- `capabilities` 仅限 Feature 集合：`notes-center`、`reader-drawer`、`agent-tools`、`ai-assistant`、`rag-knowledge`；
- `domains` 通常为 `[]`，`auth` 只能省略或设为 `{ "type": "none" }`。

> [!CAUTION]
> **私密书权限自律**：当前 `pluginContext.ts` 允许注册方自行设置 `allowPrivate: true` 或 `privacy: 'all'`（尚未实现宿主按插件身份强制授权，属 [09 号评审](./09-architecture-review-and-roadmap.md) P0 待办）。除 `plip.notes` 等经审核确有本地私密笔记需求的场景外，所有槽位与事件订阅必须保持默认 `'public-only'` / `allowPrivate: false`，严禁把私密书内容送入外部网络或 AI 模型。

---

## 二、`@plip-host/sdk`（API v1）导出总览

源文件位于 [`src/core/plugins/hostSdk.ts`](../../src/core/plugins/hostSdk.ts)。在仓库内编写插件时从 `../../core/plugins/hostSdk` 导入，编译脚本会自动将其重写为 `@plip-host/sdk`。

| 分类 | 导出符号 |
| :--- | :--- |
| **版本与上下文** | `HOST_SDK_VERSION` (`1`)、`useBuiltinPlugins`、类型 `PlipPluginContext` / `AgentPluginToolHost` / `AgentToolContribution` / `ReaderDrawerContribution` / `ReaderDrawerSession` / 各槽位 `*Contribution` |
| **事件与槽位底层** | `events`（`plipHostEvents`）、`slots`（全部 12 个 `register*`；插件中请一律通过 `ctx.register*` 调用以自动释放） |
| **国际化（i18n）** | `translate`、`translatePlugin`、`localizeLabel`、`localizePluginLabel`、`registerPluginTranslations`、`registerLanguagePack`、`useLocale`、`useLanguageOptions`、`formatDate`、`formatBookAuthor`、类型 `Message` / `CountedMessage` / `PluginTranslationBundle` / `LanguagePackRegistration` |
| **UI 组件与动画** | `BookCover`、`Drawer`、`DrawerHeader`、`DrawerCloseButton`、`MotionPresence`、`NavBackButton`、`ReaderSlideDrawer`、`readerDrawerHeaderPadding`、`useExitTransition`、`useListTransition` |
| **内置图标** | `BookOpen`、`Check`、`Copy`、`Download`、`ExternalLink`、`Highlighter`、`Loader2`、`MessageSquare`、`Pencil`、`Search`、`Send`、`Sliders`、`Sparkles`、`Trash2`、`X` |
| **标注、工具与原生桥** | `HIGHLIGHT_COLORS`、`HIGHLIGHT_STYLES`、`formatNotesAsMarkdown`、`downloadTextFile`、`uid`、`chapterTitle`、`saveNativeTextFile`、`triggerHaptic` |

---

## 三、`activate(ctx)` 与全部 12 个宿主扩展槽位

入口文件导出具名函数 `activate(ctx: PlipPluginContext)`，可选返回一个清理函数（等价于 `ctx.onDispose(fn)`）：

| # | 注册方法 | 槽位 / 能力 | 核心字段与默认隐私策略 |
| :---: | :--- | :--- | :--- |
| 1 | `ctx.registerWorkspacePage` | 工作区标签页与路由 | `{ id, tabId, label, icon, order, priority: 'primary' \| 'secondary', allowPrivate?, render }`；默认 `allowPrivate: false` |
| 2 | `ctx.registerSettingsSection` | 设置子页注入区块 | `{ id, page: 'tasks' \| 'ai' \| 'voice' \| 'library' \| 'plugins' \| string, order, pluginName?, when?, render }` |
| 3 | `ctx.registerReaderDrawer` | 阅读器侧滑面板 / 顶层弹层 | 异步懒加载 `load: () => Promise<ReaderDrawerContribution[]>`；每项 `{ id, layer: 'panel' \| 'overlay', render(session) }` |
| 4 | `ctx.registerReaderToolbar` | 阅读器 Dock / 移动底栏按钮 | `{ id, label, icon, order, placement?: 'dock' \| 'mobile' \| 'both', privacy?, panelId?, badge?, isActive?, when?, onSelect }`；默认 `'public-only'` |
| 5 | `ctx.registerSelectionActions` | 阅读器划词工具栏动作 | `getActions(selCtx) => ReaderSelectionAction[]`（`group`: `'core' \| 'notes' \| 'ai' \| 'plugin'`）；默认 `'public-only'` |
| 6 | `ctx.registerCommand` | 命令面板与阅读器单键快捷键 | `{ id, scope: 'global' \| 'reader' \| 'shelf', shortcut?, label, icon, order, privacy?, when?, execute }`；默认 `'public-only'` |
| 7 | `ctx.registerReaderTheme` | XSS 安全声明式阅读主题 | `{ id, label, base: 'light' \| 'sepia' \| 'dark', order, tokens }`；`tokens` 仅接受 Hex / `rgb()` / `rgba()`，自动映射 `--plip-*` 变量 |
| 8 | `ctx.registerReaderBlockDecorator` | 正文段落后置视觉扩展 | `{ id, order, privacy?, renderAfter(blockCtx) }`；默认 `'public-only'` |
| 9 | `ctx.registerAgentTools` | AI Agent 工具（`zod` Schema） | 懒加载 `load()` 返回 `AgentToolContribution[]`；默认 `'public-only'`，工具名全局唯一 |
| 10 | `ctx.registerBookParser` | 自定义电子书格式解析器 | `{ id, extensions, format, priority?, canParse?, parse }`；按最长后缀优先 → `priority` 降序 → `id` 字典序匹配 |
| 11 | `ctx.registerTranslations` | 插件隔离词表 & `ctx.t()` | 传入 `PluginTranslationBundle`（支持复数元组 `[param, one, other]` 与 `{param}` 插值），缺词回退宿主词表 |
| 12 | `ctx.registerLanguagePack` | 宿主界面新语言包 | `{ locale, label, fallbackLocale?, load }`；禁止覆盖内置 4 语种（`zh-CN` / `zh-TW` / `en` / `ja`） |

### 宿主领域事件总线（`ctx.events`）

通过 `ctx.events.on(event, handler)` / `ctx.events.once(event, handler)` 订阅；所有监听器均隔离 `try/catch`，并默认过滤 `isPrivate === true` 事件：

| 事件名 | Payload 字段 |
| :--- | :--- |
| `book:imported` / `book:opened` | `{ bookId, title, format, isPrivate? }` |
| `book:closed` | `{ bookId, isPrivate? }` |
| `book:deleted` | `{ bookIds: ReadonlyArray<string>, isPrivate? }` |
| `reading:progress` | `{ bookId, chapterIndex, progress, isPrivate? }` |
| `annotation:created` / `updated` / `deleted` | `{ bookId, annotationId, isPrivate? }` |
| `plugin:toggled` | `{ pluginId, enabled }` |

> 真实使用范例可直接参考 [`src/plugins/notes/packageEntry.tsx`](../../src/plugins/notes/packageEntry.tsx)、[`src/plugins/notes/readerDrawers.tsx`](../../src/plugins/notes/readerDrawers.tsx)、[`src/plugins/notes/agentTools.ts`](../../src/plugins/notes/agentTools.ts) 与 [`src/plugins/ai/packageEntry.tsx`](../../src/plugins/ai/packageEntry.tsx)。

---

## 四、UI 设计规范、组件原语与多端适配

### 1. 样式打包机制与约束
- `scripts/build-feature-plugins.mjs` 仅编译输出单文件 `source-package/index.js`，**`featurePluginRuntime.ts` 不加载独立的 `.css` 文件**。
- 仓库内一方插件（`src/plugins/**`）能够使用 Tailwind 工具类，是因为主应用构建时 Tailwind 扫描了 `src/plugins/**`；若插件被单独编译或在主应用未重建时热改新增未出现过的原子类，对应样式不会存在于宿主样式表中。
- **推荐做法**：优先复用 `@plip-host/sdk` UI 组件与宿主 `--plip-*` CSS 变量，必要时用内联 `style` 或在 `activate(ctx)` 中挂载带唯一前缀的 `<style>`（并在 `ctx.onDispose` 中卸载）。

### 2. 语义化 Design Tokens（`--plip-*`）

定义于 [`src/styles/tokens.css`](../../src/styles/tokens.css)，自动联动浅色模式、深色模式（`:root[data-theme="dark"]`）、阅读纸张（`[data-paper="light" | "sepia" | "dark"]`）、自定义阅读主题与用户强调色。**禁止硬编码浅/深色固定色值**：

| 类别 | CSS 变量 | 用途 |
| :--- | :--- | :--- |
| **背景与表面** | `--plip-bg` / `--plip-paper` / `--plip-surface` / `--plip-surface-muted` / `--plip-surface-hover` | 页面底色、阅读纸张、卡片/抽屉主表面、次级/输入框底色、悬停态 |
| **文字层级** | `--plip-ink` / `--plip-ink-soft` / `--plip-ink-muted` | 主正文、次级说明与图标、辅助元信息与占位符 |
| **强调与警示** | `--plip-accent` / `--plip-accent-hover` / `--plip-accent-soft` / `--plip-danger` / `--plip-danger-soft` | 主题强调色与危险操作态 |
| **边框与阴影** | `--plip-border` / `--plip-border-strong` / `--plip-shadow` / `--plip-shadow-lg` / `--plip-drawer-shadow` | 分割线与浮层层级 |
| **富文本与安全区** | `--plip-quote-bg` / `--plip-code-bg` / `--plip-top-inset` / `--plip-safe-bottom` | 摘录/代码底色与刘海/手势条避让 |

### 3. `@plip-host/sdk` UI 组件 Props 参考

- **`Drawer` / `DrawerHeader` / `DrawerCloseButton`**（通用抽屉与阅读器 `overlay` 弹层）：
  - `Drawer` Props：`label`（必填，无障碍名）、`descriptionId?`、`onClose?`、`toggleKey?`、`width?`（默认 `sm:max-w-md`）、`placement?: 'responsive' | 'side'`（`responsive` 在 `< 640px` 渲染为可下拉关闭的底部 Sheet，桌面端为右侧面板）、`compact?`、`obscureBackground?`。
  - 内置 Portal、焦点陷阱、`inert` 背景、Esc / iOS 侧滑关闭、自动继承当前阅读器 `data-paper`；支持 `data-drawer-autofocus` 与 `data-no-sheet-drag`。
  - `DrawerHeader` Props：`title`、`onClose?`、`icon?`。
- **`ReaderSlideDrawer` 与 `readerDrawerHeaderPadding`**（阅读器 `layer: 'panel'` 主面板）：
  - `ReaderSlideDrawer` Props：`side: 'left' | 'right'`（必填）、`label: string`（必填）、`maxWidth?: string`（默认 `'max-w-md'`）、`onClose: () => void`（必填）。
  - 自带移动端横向滑动关闭（横向滚动子容器可加 `data-no-drawer-drag` 避免冲突）、macOS 沉浸标题栏避让与底部安全区留白；顶栏配合 `readerDrawerHeaderPadding('sm:pt-3.5' | 'sm:pt-4')` 与 `DrawerCloseButton`。
  - 宿主 `ReaderDrawerStack` 已在外层包裹 `MotionPresence` 与 `PluginErrorBoundary`，抽屉关闭态直接返回 `null` 即可。
- **`NavBackButton`**：`{ onClick, label, desktopLabel?, className? }`，移动端 44pt+ 触控热区 + 触觉反馈，桌面端紧凑幽灵按钮。
- **`BookCover`**：`{ book, size?: 'sm' | 'md' | 'lg', className?, children? }`，自动处理原生封面协议与无封面排版生成。
- **动效与触觉**：`MotionPresence`（`exitMs = 240`，尊重 `prefers-reduced-motion`）、`useExitTransition(durationMs, onFinish)`、`useListTransition<El>(changeKey)`、`triggerHaptic(kind?)`（iOS/Android 触觉反馈，桌面/Web 静默无操作）。

### 4. 布局容器、多端适配与安全红线
- **工作区页面（`registerWorkspacePage`）**：已访问页面保持挂载（`.plip-kept-page`），用 `pageCtx.active` 控制非活跃态节能；布局复用 `.plip-page-gutter`（`@container page` 响应式边距 + 左右安全区）、`.plip-safe-top` 与 `.plip-content-scroll`（自动留出底部悬浮导航高度 `--plip-bottom-chrome-height`）。
- **设置区块（`registerSettingsSection`）**：复用 `.plip-settings-card`、`.plip-settings-row`、`.plip-settings-field`、`.plip-setting-switch` 与原生设置页保持视觉一致，并填写 `pluginName` 供错误边界显示。
- **iOS WKWebView 文本选择红线**（见 [`src/styles/base.css`](../../src/styles/base.css)）：
  - **严禁**对 `html`、`body`、`#root`、`*` 或阅读器正文祖先设置 `user-select: none` / `-webkit-user-select: none`（会破坏 iOS 长按划词粒度）；
  - 工作区与抽屉默认不可选中文本以保持原生手感，若展示需允许用户复制的摘录或笔记文本，显式添加 `.select-text`。
- **触控与折叠屏**：粗指针触屏按钮热区 ≥ 44×44 px（`2.75rem`）；hover 效果包在 `@media (hover: hover)` 内；容器布局基于 `@container page` 而非 `window.innerWidth` 以兼容侧边栏、折叠屏双栏与 iPhone Duo 右侧轨。
- **错误边界降级**：工作区页面、设置区块与阅读器抽屉均由 [`PluginErrorBoundary`](../../src/components/common/PluginErrorBoundary.tsx) 包裹，异常自动以 `errorCode: 'ui_crash'` 记入诊断面板，并就地提供「重试 / 停用」恢复按钮。

---

## 五、编译、测试与架构边界守护

### 1. 编译一方 Feature 插件

```bash
# 编译 src/plugins/*/packageEntry.tsx -> source-package/index.js
node scripts/build-feature-plugins.mjs

# 一键编译 + 打包全部 .plipx + 生成 registry.json
pnpm plugins:build
```

`scripts/build-feature-plugins.mjs` 在编译期强制执行三项校验：
1. **生产级自动 JSX 运行时**：始终以 `mode: 'production'` 与 `react/jsx-runtime` 编译（即使在 `NODE_ENV=development` 下调用），若产物出现 `jsxDEV` 或 `react/jsx-dev-runtime` 直接报错（测试见 [`scripts/build-feature-plugins.test.mjs`](../../scripts/build-feature-plugins.test.mjs)）；
2. **SDK 收敛**：除历史遗留的 `ai` 外，其他 Feature 插件只能通过 `@plip-host/sdk` 与对等依赖接入，禁止直接引用 `@plip-host/src/*`；
3. **桥接表校验**：自动验证所有 `@plip-host/*` 外部依赖均已在 `src/lib/native/featureHostBridge.ts` 注册。

### 2. 架构边界与内核测试

```bash
node --import ./scripts/ts-resolve-register.mjs --test \
  "src/core/plugins/hostKernel.test.mjs" \
  "src/lib/native/featurePluginRuntime.test.mjs" \
  "scripts/build-feature-plugins.test.mjs" \
  "src/architecture.test.mjs"
```

[`src/architecture.test.mjs`](../../src/architecture.test.mjs) 强制守卫：
- 宿主代码只能经 `src/plugins/builtin.ts` 或 `src/plugins/<id>/entry.tsx` 引用内置插件；
- `src/core/` 与 `src/components/reader/` 严禁导入任何 `src/plugins/` 模块；
- 插件之间禁止相互直接导入（跨插件协作应经宿主槽位或 `ctx.events`）；
- 字面量 `'plip.youtube'` 只允许出现在 `src/lib/media/mediaSourceIdentity.ts`。
