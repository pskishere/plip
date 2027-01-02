# 外部内容源插件开发指南（Source Plugins）

外部内容源插件（`kind: "source"`，可省略）运行在隔离的 **Web Worker 沙箱**中，采用单文件 CommonJS 入口（`module.exports = { ... }`），无需任何构建工具即可直接编写，适用于**书源**、**媒体源**、**外部划词词典**与**笔记导出目标**四类能力。

---

## 一、沙箱运行时与 `host.*` RPC 参考

插件脚本执行时，全局注入只读冻结的 `host` 对象，作为受支持的宿主通信通道。当前 Worker bootstrap 屏蔽 `fetch`、`XMLHttpRequest`、`WebSocket`、`indexedDB`、`eval`、`Function` 等 API，并拒绝动态 `import()`。插件开发不得绕开 RPC；这些措施仍需跨运行环境对抗测试，不应将其理解为已经证明的强沙箱。详见 [安全模型](./manifest-and-security.md#七沙箱隔离与网络防火墙) 与 [后续架构优化路线](../plugin-architecture/09-architecture-review-and-roadmap.md)。

### 1. `host.http.fetch(request)`

发起受控 HTTPS 请求（目标主机必须在 `manifest.domains` 白名单内，防 SSRF 校验通过）。

```ts
interface HostHttpRequest {
  url: string;
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD';
  headers?: Record<string, string>;
  body?: string;                // UTF-8 字符串，≤ 4 MB
  timeoutMs?: number;           // 原生端钳位至 1,000–30,000 ms（默认 15,000）
  redirect?: 'deny' | 'manual'; // 强烈建议始终传 'deny'
  auth?: HostHttpAuthSpec;      // 声明式鉴权，由宿主注入敏感请求头
}

interface HostHttpResponse {
  status: number;
  url: string;
  headers: Record<string, string>; // 键名均为小写；`set-cookie` 永不透传
  bodyText: string;                // 响应体 ≤ 4 MB
}
```

#### 声明式鉴权（`request.auth`）

密钥与 Cookie 明文始终保留在宿主侧（原生端由 Rust AES-256-GCM 加密库托管），插件通过 `request.auth` 声明需要注入的鉴权方式：

| `auth.kind` | 参数结构 | 宿主注入行为 | 支持平台 |
| :--- | :--- | :--- | :--- |
| `sapisidhash` | `{ kind: 'sapisidhash', origin: 'https://www.youtube.com' }` | 使用该插件在精确 `origin` 下托管的 `SAPISID` / `__Secure-1PAPISID` / `__Secure-3PAPISID` Cookie 计算 `SAPISIDHASH` `Authorization` 头，并附加 `Origin`、`X-Origin`、`Referer`、`X-Goog-AuthUser: 0` | Desktop / Android / iOS |
| `bearer` | `{ kind: 'bearer', secretKey: 'apiToken' }` | 读取 `manifest.settings` 中声明为 `type: "secret"` 的密钥，注入 `Authorization: Bearer <secret>` | 全平台（含 Web） |
| `basic` | `{ kind: 'basic', secretKey: 'password', usernameKey?: 'username' }` | 读取 `secretKey` 与可选非密钥设置项 `usernameKey`，拼为 `username:secret`（无用户名时仅 `secret`）做 Base64 编码后注入 `Authorization: Basic <encoded>` | 全平台（含 Web；注：原生端从声明式设置读取 `usernameKey`，并支持默认值回退） |
| `header` | `{ kind: 'header', headerName: 'X-API-Key', secretKey: 'apiKey', prefix?: 'Token ' }` | 校验 `headerName` 非受保护传输头后，注入 `<headerName>: <prefix><secret>` | 全平台（含 Web） |

> [!TIP]
> 在原生端，`bearer` / `basic` / `header` 引用的 `secretKey` 必须在 `manifest.settings` 中声明为 `type: "secret"`，否则返回 `undeclared_setting_secret`；若用户尚未配置该密钥，返回 `auth_required`。

---

### 2. `host.auth`

管理插件的账号会话展示与宿主托管凭据（Cookie / 认证头），明文凭据永不回传给脚本：

| 方法 | 签名 | 说明 |
| :--- | :--- | :--- |
| `host.auth.getSession()` | `() => Promise<{ signedIn: boolean; label?: string }>` | 读取非敏感会话状态（如当前登录邮箱或用户名）。 |
| `host.auth.saveSession(meta)` | `(meta: { label?: string; origins?: string[]; cookies?: Record<string, string>; headers?: Record<string, string> }) => Promise<void>` | 保存会话展示名；当同时传入 `origins` 与 `cookies`/`headers` 时，宿主按 `manifest.domains` 校验后将其写入加密凭据库，并在后续对匹配 `origin` 的 `host.http.fetch` 与文件下载中自动注入。 |
| `host.auth.clearSession()` | `() => Promise<void>` | 清除非敏感会话展示信息。 |
| `host.auth.hasCookies()` | `() => Promise<boolean>` | 查询该插件在宿主凭据库中是否存在有效托管 Cookie / 凭据。 |
| `host.auth.clearCookies()` | `() => Promise<void>` | 清空该插件的全部托管凭据。 |
| `host.auth.openLogin()` | `() => Promise<boolean>` | 仅原生端支持：打开 `manifest.auth.loginUrl` 对应的内嵌登录 WebView，用户完成登录并捕获 `signedInCookies` 后返回 `true`。Web 端调用会抛出 `webview_login_desktop_only`。 |

---

### 3. `host.storage`

按插件 ID 严格隔离的轻量 KV 存储（原生端以 `plugin:<id>:<key>` 存入 SQLite；Web 端存入 IndexedDB）。

| 方法 | 签名 | 约束 |
| :--- | :--- | :--- |
| `host.storage.get(key)` | `(key: string) => Promise<string \| null>` | 键长 1–128，仅允许 `[A-Za-z0-9._-:]`。 |
| `host.storage.set(key, value)` | `(key: string, value: string) => Promise<void>` | 单值 ≤ 256 KB，每插件最多 256 个键（超出返回 `plugin_storage_quota_exceeded`）。 |
| `host.storage.remove(key)` | `(key: string) => Promise<void>` | 删除指定键。 |

> [!WARNING]
> `__session` 与 `__settings` 为宿主内部保留键名，请勿在插件中直接读写这两个键。

---

### 4. `host.settings`

只读访问用户在「设置 → 插件 → 配置」中保存的声明式设置项（详见 [manifest-and-security.md](./manifest-and-security.md#四声明式插件设置settings)）：

| 方法 | 签名 | 说明 |
| :--- | :--- | :--- |
| `host.settings.get(key)` | `(key: string) => Promise<string \| number \| boolean \| null>` | 返回非 `secret` 字段的值（未保存时自动回退到 `manifest.settings[].default`）；对 `secret` 字段始终返回 `null`。 |
| `host.settings.getAll()` | `() => Promise<Record<string, string \| number \| boolean>>` | 返回全部非 `secret` 字段键值表。 |
| `host.settings.hasSecret(key)` | `(key: string) => Promise<boolean>` | 仅返回指定 `secret` 键是否已被用户配置，绝不暴露明文。 |

---

### 5. `host.log`

输出受限日志到插件诊断面板（同步调用，自动脱敏并写入当前会话 200 条环形缓冲区）：

- `host.log.info(message)`
- `host.log.warn(message)`
- `host.log.error(message)`

---

## 二、标准错误码（`SourceErrorCode`）

插件方法抛出 `new Error('<code>')` 或在结果对象中返回 `errorCode` 时，应使用以下标准错误码，以便宿主展示准确的本地化提示：

| 错误码 | 含义与建议触发场景 |
| :--- | :--- |
| `network` | 网络连接失败、DNS 解析失败 |
| `timeout` | 请求或操作超时（Worker 假死被终止的 `plugin_hung` 也会归一为 `timeout`） |
| `rate_limited` | 触发上游限流（如 HTTP `429`） |
| `auth_required` | 未登录、登录态过期、缺少密钥或 HTTP `401` / `403` |
| `quota` | 达到账户每日下载限额或 API 配额上限 |
| `unavailable` | 上游服务不可用（`5xx`）或未知错误兜底 |
| `invalid_response` | 上游返回非法 JSON/HTML，或 URL 无法解析（同时用于触发媒体源合集回退） |
| `file_unavailable` | 目标书籍文件不可下载或下载链接缺失 |

---

## 三、四类外部内容源插件接口契约

### 1. 书源插件（`book-search` / `book-download`）

**宿主接入位置**：
- 启用 `book-search` 能力的插件会自动作为独立工作区标签页出现在桌面侧栏、移动端导航与命令面板中（标签名优先使用 `locales[locale].navLabel`），同时可作为书架搜索的外部书源入口。
- 用户触发下载后，宿主拿到 `resolveDownload` 返回的 URL，通过 Rust 流式落盘命令（或 Web 端 `/api/plugin/download`）直接下载至本地并自动入库，大文件不经过 JS 沙箱内存。
- **AI 助手自动联动（无需额外代码）**：当插件已启用且处于非私密书上下文时，宿主会自动通过 `search_book_source` 与 `download_book_from_source` 工具将标准 `search` / `resolveDownload` 能力暴露给 AI 助手（含跨轮候选缓存、格式预检、每轮最多 2 本的下载额度熔断，以及未登录/额度耗尽提示）。

**导出接口**：

```ts
interface SourceBookItem {
  externalId: string;
  title: string;
  author?: string;
  coverUrl?: string;  // 须匹配 manifest.assetDomains 或 manifest.domains 的 https:// 链接
  ext?: string;       // 如 'epub' | 'pdf' | 'mobi' | 'cbz'
  sizeText?: string;  // 如 '4.2 MB'
  raw?: unknown;      // 透传给 resolveDownload 的原始元数据
}

// module.exports 契约
interface BookSourceExports {
  search(params: { query: string; page: number; site?: string }): Promise<{
    items: SourceBookItem[];
    hasNext: boolean;
    totalPages?: number;
    site?: string;
  }>;
  resolveDownload(params: { externalId: string; item: SourceBookItem; site?: string }): Promise<
    | { ok: true; url: string; headers?: Record<string, string>; fileName: string; format?: string }
    | { ok: false; errorCode: SourceErrorCode }
  >;
  // 可选：切换镜像站
  setSite?(site: string): Promise<void>;
  // 可选：当 manifest.auth.type === "form" 时实现
  login?(form: Record<string, string>): Promise<{ signedIn: boolean; label?: string }>;
  logout?(): Promise<void>;
  account?(): Promise<{ signedIn: boolean; label?: string }>;
}
```

**实现要点**：书源插件可通过 `host.storage` 持久化用户选中的站点，返回匹配 `manifest.assetDomains` 的封面链接，并将上游异常映射为标准 `SourceErrorCode`（如 `auth_required`、`quota`、`file_unavailable`）。

---

### 2. 媒体源插件（`media-resolve` / `media-collection` / `media-subtitles`）

**宿主接入位置**：
- 声明 `urlMatchPatterns` 后，用户在书架粘贴匹配的 HTTPS 链接会自动路由至该插件；
- 插件也会在书架顶部工具栏渲染为媒体源入口按钮（支持浏览订阅频道与播放列表）。

**导出接口**：

```ts
type SourcePlayable =
  | { kind: 'embed'; url: string }
  | { kind: 'stream'; url: string }  // 仅接受公网 HTTPS 直链
  | { kind: 'download-required' };   // 由宿主调用 yt-dlp / 原生下载器离线化

interface MediaSourceExports {
  resolveMedia(url: string): Promise<{
    externalId: string;
    title: string;
    author?: string;
    duration?: number;   // 秒
    coverUrl?: string;
    restricted?: boolean;
    playable: SourcePlayable;
    captionTracks?: Array<{ id: string; language: string; label: string }>;
  }>;

  // 声明 `media-collection` 时实现
  resolveCollection?(url: string): Promise<{
    externalId: string;
    kind: string;        // 如 'playlist' | 'channel'
    title: string;
    author?: string;
    coverUrl?: string;
    items: Array<{
      externalId: string;
      title: string;
      durationSeconds: number;
      thumbnail: string;
      url?: string;
    }>;
  }>;

  // 声明 `media-subtitles` 时实现
  fetchCaptions?(params: { trackId: string }): Promise<
    Array<{ start: number; end: number; text: string }> // start / end 单位为秒
  >;

  // 可选：用户订阅列表与频道播放列表
  listSubscriptions?(): Promise<Array<{
    externalId: string;
    title: string;
    handle?: string;
    coverUrl?: string;
    url: string;
  }>>;
  listChannelPlaylists?(url: string): Promise<Array<{
    externalId: string;
    title: string;
    itemCount?: number;
    coverUrl?: string;
    url: string;
  }>>;
}
```

> [!IMPORTANT]
> **合集回退契约**：用户粘贴匹配 `urlMatchPatterns` 的链接时，宿主会**先调用 `resolveMedia(url)`**。如果该链接实际指向合集（播放列表 / 频道）而非单条媒体，`resolveMedia(url)` **必须抛出 `new Error('invalid_response')`**；只要插件声明了 `media-collection`，宿主就会自动回退调用 `resolveCollection(url)`。
>
> 宿主会按 `col_<pluginId>_<externalId>` 生成跨设备稳定的合集 ID。若 `fetchCaptions` 返回空数组或无可用字幕，宿主会自动按当前平台能力回退到本地 ASR 转写。

**实现要点**：媒体源插件建议严格校验输入 URL 主机白名单，并结合 `host.auth.hasCookies()` 与声明式 `req.auth` 安全接入站点接口。

---

### 3. 外部词典插件（`dictionary-lookup`）

**宿主接入位置**：阅读器划词查词抽屉（`WordLookupDrawer`）中与宿主内置词典并行显示标签页，并在非私密上下文中自动通过 `lookup_plugin_dictionary` 工具暴露给 AI 助手查词。单次调用超时为 **10 秒**。

**导出接口**：

```ts
interface DictionarySourceExports {
  lookup(params: {
    term: string;
    sourceLanguage: string;
    targetLanguage: string;
  }): Promise<{
    phonetic?: string;
    audioUrl?: string;     // 仅接受公网 HTTPS 链接，非 HTTPS 或私网地址会被宿主过滤
    meanings: Array<{      // 宿主最多保留前 6 组词性，每组最多 5 条释义
      partOfSpeech?: string;
      definitions: Array<{ definition: string; example?: string }>;
    }>;
    attribution?: string;  // 词典来源署名
    sourceUrl?: string;    // 仅接受公网 HTTPS 链接
  } | null>;
}
```

- 查无此词时返回 `null`（不要抛出异常，避免计入熔断失败计数）。
- **隐私硬隔离**：私密书（`book.isPrivate === true`）绝不会触发外部词典调用。

---

### 4. 笔记导出目标插件（`export-target`）

**宿主接入位置**：笔记中心与阅读器笔记抽屉的「导出」菜单，并在非私密上下文中自动通过 `export_notes_via_plugin` 工具暴露给 AI 助手导出公开书籍笔记。单次调用超时为 **25 秒**。

**导出接口**：

```ts
interface ExportTargetExports {
  exportNotes(params: {
    book: { id: string; title: string; author?: string; format?: string };
    annotations: Array<{
      id: string;
      quote: string;
      chapterTitle?: string;
      color?: string;
      thoughts: Array<{ id: string; content: string; isAi?: boolean; createdAt: number }>;
      createdAt: number;
      updatedAt: number;
    }>;
    bookmarks: Array<{
      id: string;
      chapterTitle?: string;
      excerpt?: string;
      createdAt: number;
    }>;
    markdown: string; // 宿主预渲染好的完整 Markdown 文档
  }): Promise<{
    ok: boolean;
    message?: string;
    url?: string;                // 可选：导出成功后的远程页面公网 HTTPS 链接
    errorCode?: SourceErrorCode; // 失败时返回标准错误码
  }>;
}
```

#### 实战示例：基于声明式设置与 Bearer 鉴权的笔记同步插件

**`manifest.json`**（节选）：

```json
{
  "id": "demo.webhook-export",
  "name": "Webhook Notes Export",
  "version": "1.0.0",
  "minAppVersion": "1.0.2",
  "platforms": ["desktop", "android", "ios", "web"],
  "capabilities": ["export-target"],
  "domains": ["notes.example.com"],
  "settings": [
    {
      "key": "folderId",
      "type": "text",
      "label": "目标目录 ID",
      "required": true
    },
    {
      "key": "apiToken",
      "type": "secret",
      "label": "API Token",
      "required": true
    }
  ],
  "entry": "index.js"
}
```

**`index.js`**：

```js
module.exports = {
  async exportNotes({ book, annotations, bookmarks, markdown }) {
    const folderId = await host.settings.get('folderId');
    const hasToken = await host.settings.hasSecret('apiToken');
    if (!folderId || !hasToken) {
      return { ok: false, errorCode: 'auth_required', message: '请先在插件设置中填写目录 ID 和 API Token' };
    }

    const res = await host.http.fetch({
      url: 'https://notes.example.com/v1/notes',
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      auth: { kind: 'bearer', secretKey: 'apiToken' },
      body: JSON.stringify({
        folderId,
        bookId: book.id,
        title: book.title,
        author: book.author || '',
        annotationCount: annotations.length,
        bookmarkCount: bookmarks.length,
        markdown,
      }),
      timeoutMs: 20000,
      redirect: 'deny',
    });

    if (res.status === 401 || res.status === 403) return { ok: false, errorCode: 'auth_required' };
    if (res.status === 429) return { ok: false, errorCode: 'rate_limited' };
    if (res.status < 200 || res.status >= 300) return { ok: false, errorCode: 'unavailable' };

    let data = {};
    try {
      data = JSON.parse(res.bodyText || '{}');
    } catch {
      // 允许空响应体
    }
    return {
      ok: true,
      message: `已同步《${book.title}》的 ${annotations.length} 条笔记`,
      ...(typeof data.url === 'string' && data.url.startsWith('https://') ? { url: data.url } : {}),
    };
  },
};
```

---

## 四、Web 端与原生端能力对照

如果希望插件同时支持 Plip Web 阅读器，请在 `manifest.platforms` 中加入 `"web"`，并留意以下平台差异：

| 能力 | 原生端（Desktop / Android / iOS） | Web 阅读器（`webPluginHost.ts` + `/api/plugin/*`） |
| :--- | :--- | :--- |
| Web Worker 沙箱与 `host.http.fetch` | ✅ 经 Rust `plugin_http_fetch` 直连 | ✅ 经同源代理 `POST /api/plugin/fetch` 转发 |
| `host.storage` / 非密钥 `settings` | ✅ SQLite `kv` 表 | ✅ IndexedDB `plip_web_plugins_v1` |
| `type: "secret"` 密钥与 `bearer` / `header` 鉴权 | ✅ Rust AES-256-GCM 加密库 | ✅ IndexedDB `secrets` 库（代理请求头注入） |
| `auth.type === "form"` 与 `saveSession` | ✅ | ✅ |
| `auth.type === "webview-cookies"` / `openLogin` | ✅ 三端内嵌 WebView（桌面还支持浏览器 Cookie 导入） | ❌ 不支持（调用 `openLogin` 返回 `webview_login_desktop_only`） |
| `req.auth.kind === "sapisidhash"` | ✅ Rust 侧使用托管 Cookie 代签 | ❌ 不支持（依赖该鉴权的媒体源插件不应声明 `"web"` 平台） |
| 大文件下载（`resolveDownload`） | ✅ 流式落盘至临时文件，支持进度事件与中途取消 | ✅ 经 `POST /api/plugin/download` 流式转发 |
| 归档最大文件数 | ≤ 128 | ≤ 64 |

---

## 五、容错机制与生命周期最佳实践

1. **懒启动与内存回收**：宿主不会在应用启动时预启动所有 Source 插件 Worker，而是在首次调用时创建；当系统发出 `plip:memory-pressure` 事件时，宿主会销毁全部空闲 Worker，下次调用自动重建。插件不应依赖 Worker 内存跨调用持久状态，需要持久化的数据请写入 `host.storage`。
2. **超时与假死探测**：单次调用超时（默认 15 秒）后，宿主会向 Worker 发送一次 `ping` 存活探测，Worker 须在 **1 秒**内回复 `pong`：
   - 若正在等待慢速 `host.http.fetch` 等异步 I/O，事件循环畅通，Worker 会保留；
   - 若因同步死循环或重计算卡死事件循环，宿主立即 `terminate()` 该 Worker（错误码 `plugin_hung`），下次调用自动重建。请避免编写耗时同步循环或巨型正则回溯。
3. **3 次连续失败熔断**：连续出现初始化失败、崩溃或超时达到 **3 次**后，运行时自动将该插件置为 `tripped`（熔断暂停）状态并销毁 Worker；任何一次成功调用都会清零失败计数。用户可在「设置 → 插件 → 诊断」中查看原因并一键重置恢复。
4. **正常业务错误不要伪装为崩溃**：查无结果返回 `null` 或 `{ items: [], hasNext: false }`；业务鉴权/限流错误抛出标准 `SourceErrorCode`（不会触发崩溃熔断）。
