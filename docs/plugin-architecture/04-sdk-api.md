# 04 · 插件注册 API 规范：菜单 · 配置 · 阅读页交互 · 同步数据

> [!NOTE]
> 历史技术参考，仅保留独立分析/实验依据。此处方案、接口及源代码链接以当时实现为准，当前开发请参阅 [现行文档索引](./README.md#当前文档索引)。

本文定义编写 Plip 插件时的具体 `contributes` 接口，并与仓库真实 UI（`SettingsModule.tsx`、`ShelfBookCards.tsx`、`AppearancePanel`、`macos_menu.rs`）和同步机制（`bookSidecarSync.ts`、`library_sync.rs`）对齐。

## 一、总览

```ts
export default definePlugin({
  id: 'plip.example',
  version: '1.0.0',
  privacy: 'public-only', // 或 'all'（默认）

  contributes: {
    routes: [...],         // 工作区路由页
    menus: [...],          // 1. 菜单与入口
    settings: {...},       // 2. 应用配置与设置面板
    reader: {...},         // 3. 阅读页交互与排版选项
    sync: {...},           // 4. 同步数据通道（TS + Rust 同构声明式合并）
    desktopJobs: [...],    // 跨设备桌面任务处理器
    commands: [...],       // 通用命令（供菜单 / 快捷键 / Agent 复用）
    agentTools: [...],     // 向 AI Agent 反向注册工具
    themes: [...],         // CSS Token 主题包
  },

  activate(ctx) { ... },
  deactivate() { ... },
  onMemoryPressure() { ... },
});
```

> **性能原则**：`contributes` 优先使用声明式纯数据描述，启动时无需加载业务组件 chunk 即可渲染导航、菜单、设置索引、快捷键表与同步 Schema。

## 二、注册菜单（`contributes.menus`）

| `location` | 实际对应 UI 位置 |
| :--- | :--- |
| `workspace.nav` | 桌面左栏 / 手机底部胶囊栏 / 折叠屏右轨（自动按 `priority` 与容量溢出到速拨菜单） |
| `shelf.header` | 书架顶部操作区（如「在线搜书」「导入 YouTube」） |
| `shelf.import` | 书架「导入」菜单数据源（本地文件 / 网页 URL / YouTube / RSS） |
| `book.context` | 书卡菜单与详情页操作（听书 / 思维导图 / 导出笔记） |
| `command.palette` | 全局 `⌘K` 命令面板 |
| `reader.header` | 阅读器顶栏右侧按钮（如 `PDF ↔ 电子书`、`翻译`） |
| `reader.toolbar` | 阅读器主工具栏（统一渲染到桌面 / 底栏 / 折叠屏右轨） |
| `reader.selection` | 划词浮条动作 |
| `reader.imagePreview` | 插图预览抽屉顶栏 |
| `native.appMenu` | macOS 原生菜单栏（对接 `src-tauri/src/macos_menu.rs`） |

```ts
export interface MenuItemContribution {
  id: string;
  location: MenuLocation;
  command: string;                         // 绑定 command ID 而非 JSX onClick，一次实现多处复用
  label: MessageKey;
  icon?: IconName;
  group?: string;
  order?: number;
  priority?: 'primary' | 'secondary';
  when?: string | ((ctx: ContextView) => boolean);
  shortcut?: string;
  badge?: (ctx: ContextView) => number | string | undefined;
}
```

## 三、注册配置（`contributes.settings`）

### 3.1 三级存储与安全边界

| `storage` | 存储位置 | 典型用途 | 是否同步 |
| :--- | :--- | :--- | :--- |
| `'local'`（默认） | 本机 SQLite / IndexedDB KV（`plugin:<id>:settings`） | 缓存开关、本机模型路径、窗口偏好 | ❌ 否 |
| `'secret'` | 系统 Keychain / keyring（Tauri 原生） | API Key、NewsAPI Key、Cookie、OAuth Token | **🚫 绝对禁止** |
| `'synced'` | 自动纳入插件全局同步通道 | 默认语言、订阅源、阅读偏好 | ✅ 是 |

### 3.2 应用设置页 / Section Schema

```ts
export interface PluginSettingsContribution {
  page?: {
    id: string;
    label: MessageKey;
    description: MessageKey;
    icon: IconName;
    order?: number;
  };
  section?: {
    targetPage: string;
    title: MessageKey;
    icon: IconName;
    order?: number;
  };
  fields?: SettingFieldSpec[];
  customComponent?: () => Promise<{ default: ComponentType<PluginSettingsProps> }>;
}

type SettingFieldSpec =
  | { key: string; type: 'boolean'; label: MessageKey; default: boolean; storage: StorageTier; when?: string }
  | { key: string; type: 'number';  label: MessageKey; default: number; min: number; max: number; step?: number; unit?: string; storage: StorageTier }
  | { key: string; type: 'select';  label: MessageKey; default: string; options: Array<{ value: string; label: MessageKey }>; storage: StorageTier }
  | { key: string; type: 'text' | 'url'; label: MessageKey; default: string; placeholder?: MessageKey; storage: StorageTier }
  | { key: string; type: 'secret';  label: MessageKey; placeholder?: MessageKey; storage: 'secret' };
```

## 四、注册阅读页交互选项（`contributes.reader`）

```ts
reader: {
  /** 向 AppearancePanel 注册设置项（support global 或 per-book） */
  appearanceOptions: [
    {
      section: 'display' | 'typography' | 'interaction' | 'paging',
      key: 'highlightUnknown',
      scope: 'global' | 'per-book',   // per-book 自动写入 book.extensions[pluginId] 并随单书 Sidecar 同步
      type: 'boolean',
      label: '高亮生词',
      default: true,
      storage: 'synced',
    },
  ],
  drawers: [{ id: 'notes', side: 'right', maxWidth: 'max-w-md', component: () => import('./NotesDrawer') }],
  tocTabs: [{ id: 'mindmap', label: '全书导图', icon: 'GitBranch', order: 30, component: () => import('./MindMapTab') }],
  tapHandlers: [{ id: 'notes.openAnnotation', selector: '[data-plip-annotation-id]', priority: 100, run: ... }],
  keybindings: [{ id: 'notes.toggleDrawer', keys: 'n', label: '打开笔记抽屉', category: '面板', run: ... }],
  textTransforms: [{ id: 'zh-convert', order: 10, apply: ... }],
  blockDecorators: [{ id: 'inline-translation', position: 'after', component: () => import('./TranslatedParagraph') }],
  highlightLayers: [{ id: 'vocabulary', priority: 25, cssName: 'plip-vocab', getRanges: ... }],
  behaviors: [{ when: (book) => Boolean(book.extensions?.news), backLabel: '新闻', backRoute: '#/news', allowMarkFinished: false, topInset: 96 }],
}
```

## 五、注册同步数据（`contributes.sync`）

对齐 Plip 现有的 **单书 Sidecar（`plip-book-v2-{hash}.json`）+ 3-Way Merge + 大文件 Shard**，并且**同时兼容 Web TS（`bookSidecarSync.ts`）与原生 Rust（`library_sync.rs`）双运行时**。

### 5.1 Sidecar 扩展结构

```ts
export interface BookSidecar {
  version: 1;
  book_id: string;
  entries: Record<string, BookEntry>;
  // 历史兼容保留
  translations: Record<string, BookScopedEntryWire>;
  translation_shards?: Record<string, TranslationShardRef>;
  tasks?: DesktopComputeJobStore;
  // 新增：按 pluginId 隔离的单书同步命名空间
  plugins?: Record<string, {
    schemaVersion: number;
    updatedAt: number;
    data: unknown;
    shards?: Record<string, { hash: string; assetName: string; size: number }>;
  }>;
}
```

全局维度（不绑定某本书，如订阅源、全局生词本、插件 `synced` 配置）使用独立文件 `plip-plugin-{pluginId}-{hash}.json`。

### 5.2 声明式合并策略（关键：TS 与 Rust 两端同构！）

> **重要约束**：因为 Tauri 原生端的同步在 Rust（`library_sync.rs`）内直接执行并读写 Dropbox，插件同步**不能依赖仅 JS 可执行的 `merge()` 回调**，而必须声明 TS/Rust 两端都能确定性执行的合并策略。

```ts
export type DeclarativeMergeStrategy =
  | { kind: 'lww'; timestampField?: string }                    // 整块最后写入胜出
  | { kind: 'record-lww'; idField?: string; tsField?: string }  // 按记录 ID 逐条 LWW（支持 tombstone 删除）
  | { kind: 'set-union' }                                       // 集合并集
  | { kind: 'three-way-map' };                                  // 与现有 entries 同构的三方基准合并

export interface PluginSyncContribution {
  bookScoped?: {
    schemaVersion: number;
    strategy: DeclarativeMergeStrategy;
    maxInlineBytes?: number;
  };
  global?: Array<{
    channel: string;              // 'settings' 会自动同步 storage === 'synced' 的字段
    schemaVersion: number;
    strategy: DeclarativeMergeStrategy;
  }>;
  shards?: {
    enabled: boolean;
  };
}
```

若极端场景需要 JS 参与合并，只能标记为 `syncRunner: 'js-post-merge'`（由原生同步拉回后交由前端在安全边界内处理并再次触发上传）。

### 5.3 四条同步铁律

1. **未知命名空间无损透传**：设备 B 未安装/禁用了某插件时，同步合并必须把远端的 `sidecar.plugins[pluginId]` 原样写回，绝不丢弃（Rust 侧使用 `#[serde(default, skip_serializing_if = "BTreeMap::is_empty")] plugins: BTreeMap<String, serde_json::Value>`）。
2. **私密书籍零泄露**：`book.isPrivate === true` 的书籍在同步入口直接拦截，绝不上传任何插件单书数据。
3. **Secret 物理隔离**：`storage: 'secret'` 字段只存在于系统 Keychain/keyring，永不进入 sync payload。
4. **Provider 协议无关**：Dropbox（及未来 WebDAV / iCloud / S3）只搬运字节流与 Revision 乐观锁，不认识任何业务插件结构。

## 六、完整最小示例：`plip.vocab`（生词本插件）

```ts
export default definePlugin({
  id: 'plip.vocab',
  version: '1.0.0',
  privacy: 'all',

  contributes: {
    routes: [{ id: 'vocab', path: '#/vocab', component: () => import('./VocabView') }],
    menus: [
      { id: 'vocab.nav', location: 'workspace.nav', command: 'vocab.open', label: '生词本', icon: 'BookA', priority: 'secondary' },
      { id: 'vocab.add', location: 'reader.selection', command: 'vocab.addFromSelection', label: '加生词', icon: 'Plus', group: 'primary', order: 25 },
      { id: 'vocab.cmd', location: 'command.palette', command: 'vocab.open', label: '打开生词本' },
    ],
    settings: {
      section: { targetPage: 'reader', title: '生词本', icon: 'BookA' },
      fields: [
        { key: 'highlightUnknown', type: 'boolean', label: '正文自动标记生词', default: true, storage: 'synced' },
        { key: 'dailyGoal', type: 'number', label: '每日复习目标', default: 20, min: 5, max: 200, storage: 'synced' },
      ],
    },
    reader: {
      appearanceOptions: [
        { section: 'display', key: 'highlightUnknown', scope: 'per-book', type: 'boolean', label: '高亮生词', default: true, storage: 'synced' },
      ],
      highlightLayers: [{ id: 'vocab-marks', priority: 20, cssName: 'plip-vocab-mark', getRanges: getVocabRanges }],
      keybindings: [{ id: 'vocab.add', keys: 'w', label: '收藏选中词到生词本', category: '学习', run: addSelectedWord }],
    },
    sync: {
      global: [{ channel: 'words', schemaVersion: 1, strategy: { kind: 'record-lww', idField: 'id', tsField: 'updatedAt' } }],
      bookScoped: { schemaVersion: 1, strategy: { kind: 'record-lww', idField: 'id', tsField: 'updatedAt' } },
    },
    agentTools: [
      { name: 'list_vocabulary', description: '查询用户收藏的生词' },
    ],
  },
});
```
