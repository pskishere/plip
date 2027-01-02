# `manifest.json` 规范、宿主托管 UI 与安全模型

每一个 `.plipx` 插件包根目录必须包含合法的 `manifest.json`。宿主在暂存校验期通过 TypeScript（`validateSourceManifest`）与 Rust（`validate_manifest`）双端共享用例对齐校验，严格拒绝任何不符合规范的包。

---

## 一、`.plipx` 归档结构

`.plipx` 是标准 ZIP 压缩包：

```text
<id>-<version>.plipx
├── manifest.json   # 必填：插件元数据、能力、域名白名单与声明式 UI 配置
├── index.js        # 必填：由 manifest.entry 指定的单一 CommonJS 入口文件
└── icon.svg        # 可选：由 manifest.icon 指定的图标（.svg / .png / .webp）
```

禁止出现绝对路径、反斜杠 `\`、`.` / `..` 路径穿越段、空字节、重复条目及符号链接。

---

## 二、`manifest.json` 完整字段参考

```json
{
  "id": "vendor.my-source",
  "name": "My Book Source",
  "version": "1.0.0",
  "minAppVersion": "1.0.2",
  "platforms": ["desktop", "android", "ios", "web"],
  "capabilities": ["book-search", "book-download"],
  "domains": ["api.example.com", "*.mirror.example.com"],
  "assetDomains": ["*.cdn.example.com"],
  "urlMatchPatterns": ["https://*.example.com/books/*"],
  "auth": {
    "type": "form",
    "fields": [
      { "name": "email", "type": "email", "label": "email" },
      { "name": "password", "type": "password", "label": "password" }
    ]
  },
  "settings": [
    {
      "key": "endpoint",
      "type": "url",
      "label": "API 地址",
      "default": "https://api.example.com"
    },
    {
      "key": "apiToken",
      "type": "secret",
      "label": "API Token",
      "required": true
    }
  ],
  "locales": {
    "zh-CN": {
      "name": "我的书源",
      "navLabel": "书源",
      "description": "搜索并导入电子书",
      "email": "邮箱",
      "password": "密码"
    },
    "en": {
      "name": "My Source",
      "navLabel": "Source",
      "description": "Search and import ebooks",
      "email": "Email",
      "password": "Password"
    }
  },
  "entry": "index.js",
  "icon": "icon.svg"
}
```

### 字段校验细则

| 字段 | 必填 | 类型 | 校验规则与说明 |
| :--- | :---: | :--- | :--- |
| `id` | 是 | `string` | 长度 2–64，匹配 `^[a-z0-9][a-z0-9._-]{1,63}$`；禁止包含 `..`，禁止以 `.`、`-` 或 `.bak` 结尾。建议使用组织前缀（如 `vendor.my-source`）；`plip.*` 命名空间保留给官方插件。 |
| `name` | 是 | `string` | 非空默认显示名称。 |
| `kind` | 否 | `"source"` | 省略时默认为 `"source"`（`"feature"` 仅限仓库内一方受信任插件，见 [内部维护指南](../plugin-architecture/10-internal-feature-plugins-guide.md)）。 |
| `version` | 是 | `string` | 语义化版本 `major.minor.patch[-prerelease]`（按 SemVer 2.0.0 规则判定升级）。 |
| `minAppVersion` | 是 | `string` | 要求的最低 Plip 版本（SemVer）；宿主版本更低时安装直接拒绝（`app_version_too_old`）。 |
| `platforms` | 是 | `string[]` | 非空数组，元素仅限 `"desktop"`、`"android"`、`"ios"`、`"web"`；不支持当前平台时安装直接拒绝（`unsupported_platform`）。 |
| `capabilities` | 是 | `string[]` | 非空数组，允许：`book-search`、`book-download`、`media-resolve`、`media-collection`、`media-subtitles`、`dictionary-lookup`、`export-target`。 |
| `domains` | 是 | `string[]` | **必须非空**。每项须为合法公网 DNS 域名或单级前缀通配符 `*.example.com`（长度 ≤ 253，至少两级标签，顶级域名为 ≥ 2 位纯字母）；禁止 IP 字面量、`localhost`、`*.local`、`*.internal`、`*.home.arpa`。 |
| `assetDomains` | 否 | `string[]` | 封面/缩略图静态资源域名白名单（格式同 `domains`）。宿主抓取封面时**永不附加 Cookie 或鉴权头**。 |
| `urlMatchPatterns` | 否 | `string[]` | 最多 32 条，单条 ≤ 256 字符。受限 Chrome Match Pattern：必须以 `https://` 开头，主机部分满足域名规则，路径以 `/` 开头且不含空白或控制字符（支持 `*` 通配，如 `https://*.youtube.com/*`），杜绝正则 ReDoS。用于把书架粘贴的链接路由至对应媒体源插件。 |
| `auth` | 否 | `object` | 认证声明，详见[第五节](#五认证方式声明-auth)。 |
| `settings` | 否 | `object[]` | 声明式设置项，最多 24 项，详见[第四节](#四声明式插件设置-settings)。 |
| `entry` | 是 | `string` | 包内相对路径（≤ 160 字符，无前导 `/`、无 `\` / `..`），通常为 `"index.js"`。 |
| `icon` | 否 | `string` | 包内相对路径，扩展名仅限 `.svg`、`.png`、`.webp`，详见[第三节](#三宿主托管-ui-图标多语言与界面落点)。 |
| `locales` | 否 | `Record<string, Record<string, string>>` | 多语言文案映射，详见[第三节](#三宿主托管-ui-图标多语言与界面落点)。 |

---

## 三、宿主托管 UI：图标、多语言与界面落点

第三方 Source 插件运行在无 DOM 的 Worker 中，**不编写界面代码**，而是通过以下声明字段与返回结构驱动 Plip 渲染跨平台一致的原生风格 UI：

### 1. 图标规范（`icon`）
- 仅支持 `.svg`、`.png`、`.webp`，文件体积 ≤ **64 KB**（打包与安装期强制校验）。
- **SVG 安全消毒**：必须以 `<svg` 开头、`</svg>` 结尾，严格禁止 `<script>`、`<foreignObject>`、`<iframe>`、`object`、`embed`、`javascript:`、`vbscript:` 及任何 `on*=` 事件属性。
- **单色自动着色（推荐）**：若 SVG 仅使用 `none`、`currentColor`、`black`、`#000` 或 `#000000` 作为 `fill` / `stroke` 且不含渐变，宿主在市场卡片、导航栏与工具栏（36×36 浅色底块内的 18×18 图标）中会自动通过 CSS `mask-image` 将其着色为当前浅/深色主题及用户强调色；多色 SVG、PNG、WebP 按原图 `<img>` 展示。

### 2. 多语言（`locales`）
`locales` 的键为语言标签（推荐提供 `zh-CN`、`zh-TW`、`en`、`ja`），常用键：
- `name`：插件完整显示名（用于插件市场、设置列表与确认卡片）；
- `navLabel`：紧凑导航栏标签（如 `OPDS` / `书源`，建议 2–6 字符；未提供时回退至 `name`）；
- `description`：功能简介（`build-plugin-registry.mjs` 自动提取写入 `registry.json`）；
- 表单字段标签键：若 `auth.fields[].label` 填写键值（如 `"email"`），宿主自动按当前语言解析。

回退顺序：精确匹配（忽略大小写）→ 基础语言前缀（如 `zh-HK` → `zh` / `zh-*`）→ `en` → 原始字段值。

### 3. 各能力在宿主界面中的呈现映射

| 插件能力 / 声明 | 宿主渲染的界面形态 | 体验优化建议 |
| :--- | :--- | :--- |
| `book-search` / `book-download` | 独立工作区标签页（桌面侧栏/移动导航）+ 书架紧凑搜索切换 + 命令面板条目 + AI 助手自动搜书/下载入库联动 | 提供简洁 `navLabel`；封面 URL 匹配 `assetDomains` 或 `domains`；返回 `ext` 与 `sizeText` 供卡片角标及 AI 格式筛选展示 |
| `media-resolve` / `media-collection` | 书架顶部工具栏图标按钮 + 媒体源抽屉（订阅频道 / 播放列表）+ 粘贴链接自动识别 | 返回清晰 `coverUrl`、`duration` 与 `author`；合集按回退契约处理 |
| `dictionary-lookup` | 阅读器 `WordLookupDrawer` 中的并行词典标签页 | 提供 `phonetic`、公网 HTTPS `audioUrl`、`meanings`（宿主最多展示 6 组 × 5 条释义）、`attribution` 与 `sourceUrl` |
| `export-target` | 笔记中心与阅读器笔记抽屉的导出菜单项 | 返回简明 `message` 作为 Toast 提示；可选返回公网 HTTPS `url` 供一键打开 |
| `manifest.settings` | 「设置 → 插件 → 配置」自动生成的表单抽屉 | 为字段补充 `description` 与 `placeholder`；密钥统一声明 `type: "secret"` |
| `manifest.auth` | `form` 自动渲染登录表单；`webview-cookies` 渲染三端内嵌登录 WebView 与桌面 Cookie 导入入口 | `form` 的 `label` 使用多语言键 |

---

## 四、声明式插件设置（`settings`）

插件可在 `manifest.json` 中声明最多 **24** 个设置项，宿主自动渲染原生配置表单并校验范围：

```ts
interface PluginSettingField {
  key: string;             // ^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$，插件内唯一
  type: 'text' | 'url' | 'boolean' | 'number' | 'select' | 'secret';
  label: string;           // 必填，1–128 字符
  description?: string;    // ≤ 512 字符
  placeholder?: string;    // ≤ 128 字符
  required?: boolean;
  default?: string | number | boolean; // `secret` 类型禁止设置 default
  options?: Array<{ value: string; label: string }>; // 仅 `select` 允许且必填（1–32 项，value 不可重复）
  min?: number;            // 仅 `number` 允许，须为有限数且 min <= max
  max?: number;            // 仅 `number` 允许
}
```

**密钥隔离原则（`type: "secret"`）**：
- 原生端写入 Rust AES-256-GCM 加密凭据库；Web 端存入 IndexedDB 独立 `secrets` 对象库；
- 插件 JS **无法读取 `secret` 明文**：`host.settings.get(key)` 返回 `null`，`host.settings.getAll()` 自动剔除密钥项；插件只能通过 `host.settings.hasSecret(key)` 查询是否已填写，并在 `host.http.fetch` 中使用声明式 `req.auth` 让宿主代为注入请求头。

---

## 五、认证方式声明（`auth`）

| `auth.type` | 适用场景 | 字段定义 | 平台支持 |
| :--- | :--- | :--- | :--- |
| `"none"`（或省略） | 无需账号，或仅靠 `settings` 里的 `secret` Token | `{ "type": "none" }` | 全平台 |
| `"form"` | 账号密码表单登录（如需要登录的书源） | `{ "type": "form", "fields": [{ "name", "type": "text"\|"email"\|"password", "label" }] }`（1–16 项） | Desktop / Android / iOS / Web |
| `"webview-cookies"` | 站点 Web 登录态 / Cookie 捕获（如需要站点登录的媒体源） | `{ "type": "webview-cookies", "loginUrl": "https://...", "cookieDomains": [".example.com"], "signedInCookies": ["SID"], "allowBrowserCookieImport"?: boolean }`（域名与 Cookie 名各 1–32 项） | 内嵌 WebView 登录：Desktop / Android / iOS；浏览器 Cookie 与 `cookies.txt` 导入：仅 Desktop |

**凭据安全机制**：
- 宿主按精确 `origin`（`scheme + host + port`）注入 Cookie 与受管头；
- `host.http.fetch` 响应中的 `Set-Cookie` 由宿主截留并合入凭据库，**不透传给插件 JS**；
- 当插件更新缩减 `domains` 或将 `auth.type` 改为 `"none"` 时，宿主自动裁剪超范围源或清空凭据。

---

## 六、权限确认、隐私边界与沙箱安全模型

### 1. 安装确认与权限升级 Diff
- 安装前，宿主在内存中暂存 `.plipx` 并校验 SHA-256、签名、Manifest、平台与最低版本兼容性，再向用户展示权限确认卡片（能力列表、允许域名、静态资源域名、URL 匹配规则、认证方式、签名验证状态）。
- 更新插件时，宿主计算 `diffPluginPermissions(prev, next)`；若新增了 `capabilities`、`domains`、`assetDomains`、`urlMatchPatterns`，或变更了 `auth` / `kind`，界面会高亮提醒用户重新确认。

### 2. 私密书（`isPrivate === true`）隔离
- **外部词典（`dictionary-lookup`）**与**笔记导出（`export-target`）**均在宿主侧对 `book.isPrivate === true` 执行**硬拦截**，绝不把私密书内容或选词发送至外部插件；
- **AI 助手联动硬隔离**：私密书籍上下文中，宿主 Harness 会自动禁用全部联网工具（`web_search` / `web_fetch`）与外部源插件工具（`search_book_source` / `download_book_from_source` / `lookup_plugin_dictionary` / `export_notes_via_plugin`），并在非私密场景对单轮自动下载施加配额熔断上限（最多 2 本）；
- **诊断日志**：不记录私密书正文，并自动将 `Bearer` / `Basic` / `SAPISIDHASH` / `Cookie` / `api_key` / `token` / `password` 等常见敏感片段脱敏为 `[REDACTED]`。

### 3. Worker 沙箱与纵深防御约束

> [!NOTE]
> **安全边界说明**：当前 Source 插件运行在专用 Web Worker 中并叠加多项代码与网络限制，属于重要的**纵深防御（Defense-in-Depth）**措施；但因应用主配置中 `csp` 为 `null` 且真实各端 WebView 渗透与资源配额仍在持续加固（详见 [09 号评审](../plugin-architecture/09-architecture-review-and-roadmap.md)），**不应将其视作已证明的强沙箱**——用户仍应只安装来自可信来源的插件。

- **静态语法禁令**：入口脚本不得出现 `import(...)` 或 `import.meta`（打包、安装与启动三端保守拦截，报错 `plugin_forbidden_syntax`；单点属性如 `obj.import()` 允许）。
- **运行时 API 封锁**：Worker 启动即置空并冻结 `fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`、`importScripts`、`Worker`、`SharedWorker`、`BroadcastChannel`、`caches`、`indexedDB`、`WebTransport`、`WebSocketStream`、`RTCPeerConnection`、`fetchLater` 以及 `navigator.sendBeacon` / `navigator.storage` / `navigator.locks`；插件编译后立即封锁 `eval`、`Function`、函数原型 `.constructor` 与字符串定时器（`string_timer_blocked`）。
- **网络防 SSRF 与请求头限制**：
  - 仅放行 `manifest.domains` 内的公网 `https://` 地址（拒绝私网 IPv4/IPv6、回环、链路本地、内网域名及带凭据 URL）；
  - 插件不可直接设置的受保护头（由 Rust 侧静默过滤）：`host`、`cookie`、`cookie2`、`authorization`、`proxy-authorization`、`content-length`、`origin`、`referer`、`transfer-encoding`、`connection`、`keep-alive`、`upgrade`、`te`、`trailer`；
  - 声明式 `header` 鉴权同样禁止覆盖 `host` / `cookie` / `cookie2` / `content-length` / `origin` / `referer` / 传输头（头名仅限 `[A-Za-z0-9_-]`，≤ 64 字符；`prefix` ≤ 64 字符且禁止 CR/LF/NUL）；
  - `host.http.fetch` 推荐始终显式传 `redirect: 'deny'`；大文件下载跨出初始 Origin 重定向时自动剥离自定义头、Cookie 与鉴权头。

---

## 七、全平台资源与配额上限一览

| 限制项 | 原生端（Rust `plugin_host.rs`） | Web 端（`webPluginHost.ts` / `plugin-proxy.mjs`） | 打包校验（`pack-plipx.mjs`） |
| :--- | :--- | :--- | :--- |
| `.plipx` 归档体积 | ≤ 8 MB | ≤ 8 MB | ≤ 8 MB |
| 解压后总大小 | ≤ 16 MB | — | ≤ 16 MB |
| 归档文件数量 | ≤ 128 | ≤ 64 | ≤ 128 |
| 入口脚本 `entry` 体积 | ≤ 2 MB | ≤ 2 MB | ≤ 2 MB |
| 图标文件 `icon` 体积 | ≤ 64 KB | ≤ 64 KB（Data URL ≤ 96 KB） | ≤ 64 KB |
| `registry.json` 体积 | ≤ 1 MB | ≤ 2 MB | — |
| `host.http.fetch` 请求体 / 响应体 | 均 ≤ 4 MB | 响应体 ≤ 4 MB | — |
| `host.http.fetch` 超时 | 1–30 秒（默认 15 秒） | 1–30 秒（默认 20 秒） | — |
| 封面静态资源抓取 | ≤ 2 MB（仅图片 MIME） | ≤ 2 MB（`jpeg`/`png`/`webp`/`gif`/`avif`） | — |
| 大文件下载上限 | ≤ 256 MB（流式落盘，支持进度与取消） | ≤ 256 MB（代理流式转发） | — |
| KV 存储单值 / 键数 / 键长 | 单值 ≤ 256 KB，≤ 256 键，键长 ≤ 128 (`[A-Za-z0-9._-:]`) | IndexedDB 隔离存储 | — |
| `settings` 项数 / `select` 选项数 | ≤ 24 项 / 每项 ≤ 32 个选项 | 同左 | 同左 |
| `urlMatchPatterns` 数量 | ≤ 32 条（单条 ≤ 256 字符） | 同左 | 同左 |
| Worker 单次调用超时 | 默认 15 秒（词典 10 秒，导出 25 秒） | 同左 | — |
| 熔断阈值 / 假死存活探测 | 连续失败 3 次熔断 / 超时后 1 秒内无应答即终止 Worker | 同左 | — |
| 诊断环形缓冲区 | 每插件 200 条（单条消息 ≤ 500 字符） | 同左 | — |
