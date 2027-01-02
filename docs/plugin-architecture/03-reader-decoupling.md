# 03 · 阅读器（ReaderView）彻底解耦规范

> [!NOTE]
> 历史技术参考，仅保留独立分析/实验依据。此处方案、接口及源代码链接以当时实现为准，当前开发请参阅 [现行文档索引](./README.md#当前文档索引)。

[`src/components/reader/ReaderView.tsx`](../../src/components/reader/ReaderView.tsx) 高达 **5,337 行**，是全工程插件化的最大瓶颈。本规范目标：**今后新增任意插件，修改 `ReaderView` 的行数为 0。**

## 一、解剖现状：7 大耦合死结

| # | 耦合死结 | 实证位置 | 影响 |
| :--- | :--- | :--- | :--- |
| **1** | 封闭的 `ActivePanel` 与抽屉挂载 | `ReaderView.tsx` (5115–5337)、`ReaderDrawers.tsx` (52) | 新增任意侧边面板或目录 Tab（如导图/生词表）都需改联合类型与分支 |
| **2** | 重复硬编码的工具栏/导航栏 | `ReaderView.tsx` (3907–4005, 4910–5019) | 目录/笔记/排版/听书/AI 问书 5 个按钮在底栏、折叠屏右轨、桌面 HUD 各写一遍；顶栏写死 PDF/翻译/字幕 input/`book.group === 'news'` |
| **3** | 顶层混写 5 种阅读表面状态 | `ReaderView.tsx` (3823, 4036–4130) | `pdfOriginalOpen`、`comicOptions`、`media`、`sourceWebOpen` 全在顶层状态里；AI 按钮直调 `captureVisiblePdfCanvasDataUrl()` |
| **4** | 封闭的 `SelectionToolbar` 回调 | `SelectionToolbar.tsx` (30–45)、`ReaderView.tsx` (5033–5112) | 划词菜单写死 8 个 props，无法动态增减 |
| **5** | 渲染管线混杂装饰与高亮 | `ReaderView.tsx` (822–836, 3393–3489) | 批注、搜索高亮、TTS 高亮、译文段、繁简转换、视频说话人 `>>` 剥离全部揉死在 `renderBlock` |
| **6** | 硬编码快捷键表与 `Escape` 关闭链 | `ReaderView.tsx` (2574–2709) | 95 行 `switch (e.key)` + 硬编码关闭优先级链 |
| **7** | 硬编码图片预览动作 | `ReaderOverlays.tsx` (93–120) | 内部直引 `imageSrcToJpegDataUrl` 并写死「识图解读」与 `!book.isPrivate` |

## 二、目标架构：Reader Host + ReaderSession + 13 个扩展点

```mermaid
flowchart TB
    subgraph ReaderHost["Reader Host（瘦身后的核心壳）"]
        Session["ReaderSession\n(Book / Position / Chapters / Selection / Annotations / HUD / Events)"]
        Privacy["Privacy Guard\n(统一强制执行 isPrivate 与 public-only 过滤)"]
        Dismiss["Dismiss Stack\n(统一 Esc / Android 返回 / iOS 侧滑返回)"]
        Highlights["Highlight Layer Host\n(基于 CSS Custom Highlight API 的分层高亮)"]
    end

    subgraph Surfaces["1. 阅读表面插件 (ReaderSurfacePlugin)"]
        S1["surface.reflow (Paged / Scroll / Dual)"]
        S2["surface.pdf-original"]
        S3["surface.comic-spread"]
        S4["surface.media (Video / Audio / Cue)"]
        S5["surface.web-original"]
    end

    subgraph Chrome["2. 阅读器布局插件 (ReaderChromeLayout)"]
        C1["reader-chrome.desktop (HUD + 浮条)"]
        C2["reader-chrome.mobile (底部胶囊栏)"]
        C3["reader-chrome.duo (右侧垂直轨)"]
    end

    subgraph FeatureContribs["3. 功能插件向阅读器注入（零修改 ReaderView）"]
        F1["reader.action (顶栏/工具栏/更多)"]
        F2["reader.drawer (左/右抽屉 & Tab)"]
        F3["reader.selection.action (划词菜单)"]
        F4["reader.block.decorator & textTransform"]
        F5["reader.highlight.layer"]
        F6["reader.keybinding (自动生成 ? 帮助)"]
        F7["reader.overlay & imagePreview.action"]
        F8["reader.behavior (返回文案/自动翻译/顶部留白)"]
    end

    FeatureContribs --> Privacy --> ReaderHost
    Chrome -- "消费 reader.action" --> ReaderHost
    Surfaces -- "实现 ReaderSurfaceHandle" --> Session
    ReaderHost --> Dismiss
    ReaderHost --> Highlights
```

## 三、核心 façade：`ReaderSession`

所有阅读器插件统一接收 `ReaderSession` 句柄：

```ts
export interface ReaderSession {
  readonly book: BookMeta;
  readonly isPrivate: boolean;
  readonly settings: ReaderSettings;
  readonly updateBook: (patch: BookMetaUpdate) => void;
  readonly updateSettings: (patch: Partial<ReaderSettings>) => void;

  readonly position: {
    readonly chapterIndex: number;
    readonly blockIndex?: number;
    readonly pageIndex?: number;
    readonly percent: number;
    readonly chapterTitle?: string;
    jumpTo: (dest: ReaderDestination, options?: { recordUndo?: boolean }) => void;
    goBack: () => void;
  };

  readonly content: {
    readonly totalChapters: number;
    getLoadedChapter: (index: number) => ChapterData | undefined;
    ensureChapterLoaded: (index: number) => Promise<ChapterData | undefined>;
    ensureAllChaptersLoaded: () => Promise<ChapterData[]>;
    getVisibleBlocks: () => Array<{ chapterIndex: number; blockIndex: number; text?: string }>;
    search: (query: string, limit?: number) => Promise<BookSearchHit[]>;
  };

  readonly selection: {
    readonly current: ReaderSelectionSnapshot | null;
    snapToSentence: () => void;
    clear: () => void;
  };

  readonly surface: {
    readonly id: string;
    readonly capabilities: ReadonlySet<'reflow' | 'visual-snapshot' | 'media-playback' | 'text-selection' | 'rtl' | 'dual-page'>;
    captureVisualSnapshot?: () => Promise<string | null>;
    getTextAt?: (chapterIndex: number, blockIndex: number, language?: string | null) => string | undefined;
  };

  readonly ui: {
    readonly hudVisible: boolean;
    setHudVisible: (visible: boolean) => void;
    readonly activePanel: { id: string; payload?: unknown } | null;
    openPanel: (panelId: string, payload?: unknown) => void;
    closePanel: () => void;
    pushDismissable: (close: () => void, priority?: number) => () => void;
    toast: (message: string) => void;
  };

  readonly annotations: {
    list: () => Annotation[];
    upsert: (anno: Annotation) => Promise<void>;
    remove: (id: string) => Promise<void>;
  };
  readonly bookmarks: {
    list: () => Bookmark[];
    toggleCurrent: () => Promise<void>;
    remove: (id: string) => Promise<void>;
  };

  readonly events: {
    on<K extends keyof ReaderEventMap>(event: K, handler: (payload: ReaderEventMap[K]) => void): () => void;
  };
}
```

### 声明式隐私护栏

每个阅读器扩展点贡献项声明 `privacy?: 'public-only' | 'all'`（联网/AI/外发类插件声明 `'public-only'`）。`Reader Host` 在过滤顶栏、工具栏、划词、图片预览、快捷键时**集中拦截一次**，私密书籍打开时自动隐去入口且快捷键静默失效，消除各处手写 `if (book.isPrivate)`。

## 四、13 个阅读器扩展点清单

| 扩展点 ID | 用途 | 贡献者（现有 + 未来） |
| :--- | :--- | :--- |
| `reader.surface` | 接管主阅读区渲染与物理交互，实现 `ReaderSurfaceHandle` | Core: `reflow`；插件: `pdf-original`、`comic-spread`、`media`、`web-original` |
| `reader.chrome` | 决定 HUD/工具栏空间排布 | `reader-chrome.desktop`、`reader-chrome.mobile`、`reader-chrome.duo` |
| `reader.action` | 注册 `header` / `toolbar` / `overflow` 动作 | 目录、排版、搜索、书签、笔记、听书、AI 问书、PDF 切换、翻译开关 |
| `reader.drawer` | 左/右侧滑抽屉面板（取代封闭 `ActivePanel`） | `toc`、`notes`、`search`、`appearance`、`shortcuts`、`translation`、`ai.companion`、`lookup` |
| `reader.toc.tab` | 向目录抽屉注册 Tab | Core: `toc`、`bookmarks`；插件: `mindmap`、未来 `characters`/`timeline` |
| `reader.selection.action` | 划词浮条按钮（`mark` / `primary` / `more`） | 复制、划线、想法、查词、问 AI、从此朗读、吸附整句、删除、未来 `Anki`/`生词本` |
| `reader.block.textTransform` | 正文渲染前纯函数文本变换链 | 繁简转换、视频说话人 `>>` 剥离 |
| `reader.block.decorator` | 段落/字幕行旁或下方的补充视图 | `ai.translate`（`TranslatedParagraph`）、未来 `注音`/`语法标注` |
| `reader.highlight.layer` | 基于 `customHighlight.ts` 的分层高亮 | `annotations`、`search`、`tts`、未来 `生词本`/`术语追踪` |
| `reader.keybinding` | 快捷键 + 分类说明（自动生成 `?` 帮助面板） | 所有阅读器动作及插件 |
| `reader.overlay` | 非抽屉类浮层/弹窗 | `ThoughtDrawer`、`ReaderWebUrlBar`、`FloatingPlayerSlot`、脚注、图片预览 |
| `reader.imagePreview.action` | 插图预览顶栏动作 | 下载、`ai.agent`（识图解读）、未来 `OCR` |
| `reader.behavior` | 按书本特征合并行为修饰器 | `plip.news`（返回文案/路由、禁用标已读完、自动翻译、顶部留白 96px） |

## 五、统一 `ReaderSurfacePlugin` & `ReaderSurfaceHandle`

```ts
export interface ReaderSurfacePlugin {
  id: string;
  match: (ctx: { book: BookMeta; destination: ReaderDestination | null; initialData: ReaderInitialData }) => number;
  toggleAction?: {
    id: string;
    label: (active: boolean) => string;
    order: number;
  };
  beforeOpen?: (book: BookMeta, ctx: BeforeOpenContext) => Promise<'proceed' | 'abort'>;
  prepareData?: (book: BookMeta, destination: ReaderDestination | null) => Promise<unknown>;
  component: () => Promise<{ default: ComponentType<ReaderSurfaceProps> }>;
}

export interface ReaderSurfaceHandle {
  turnPage?: (direction: 'next' | 'prev') => boolean;
  jumpTo?: (dest: ReaderDestination) => void;
  getVisibleBlocks?: () => Array<{ chapterIndex: number; blockIndex: number; text?: string }>;
  captureVisualSnapshot?: () => Promise<string | null>;
  getTextAt?: (chapterIndex: number, blockIndex: number, language?: string | null) => string | undefined;
  capabilities: ReadonlySet<string>;
}
```

- `surface.pdf-original` 与 `surface.web-original` 通过 `toggleAction` 自动生成顶栏切换按钮，无需写死在 Header。
- 任意实现 `captureVisualSnapshot()` 的表面（PDF 画布 / 漫画页 / 视频帧）均可被 AI 识图能力统一消费。

## 六、性能与稳定性红线

1. **高频状态留在 Surface 内部**：`scrollTop`、拖动偏移、翻页动画帧用 `useRef` + 原生事件处理，严禁塞入全局 Context。
2. **高亮复用 CSS Custom Highlight API**：`reader.highlight.layer` 仅汇总 Range，不增加包裹 DOM 节点。
3. **Drawer / Surface 全量懒加载**：贡献元信息是轻量纯数据，组件本体仅在激活时 `import()`。
4. **确定性 `Dismiss Stack` 优先级**：`popover: 40` > `selection: 30` > `drawer: 20` > `mode: 10` > `reader-exit: 0`，统一 `Escape`、Android 返回键与 iOS 侧滑返回。

## 七、5 步安全迁移路径

1. **Step 1**：抽离 `Dismiss Stack` + `reader.keybinding` 注册表。
2. **Step 2**：抽离 `reader.action` + 3 套 `ReaderChromeLayout`。
3. **Step 3**：抽离 `SelectionToolbar` → `reader.selection.action` + `reader.imagePreview.action`。
4. **Step 4**：抽离 `ActivePanel` → `reader.drawer` + `reader.toc.tab` + `BlockDecorator` / `HighlightLayer`。
5. **Step 5**：抽离 4 个 `SurfacePlugin`（PDF / Comic / Media / Web）+ `reader.behavior`。
