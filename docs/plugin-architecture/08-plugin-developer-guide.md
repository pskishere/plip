# `.plipx` 外部扩展插件开发与发布指南

本文档面向希望为 Plip 编写或托管第三方 `.plipx` 扩展包（书源 / 媒体源 / 外部词典 / 笔记导出目标）的开发者。

> [!IMPORTANT]
> - 外部 `.plipx` 插件仅在**非 App Store 原生端**（macOS / Windows / Linux / Android 侧载版 / 非 App Store iOS 版）运行；App Store 渠道构建在编译期与打包期会静态裁剪全部外部插件代码。
> - 视频播放、后台播放、`ffmpeg` / `yt-dlp`、本地 ASR 转写、桌面与移动三端统一内嵌登录 WebView、加密 Cookie/密钥保管、大文件流式下载与数据库/云同步均由 Plip 宿主统一提供，插件只需实现轻协议解析。

---

## 1. 插件包结构

`.plipx` 是标准 ZIP 压缩包（≤ 8 MB，解压后 ≤ 16 MB，≤ 128 个文件，入口脚本 ≤ 2 MB，禁止路径穿越与符号链接；官方打包脚本固定条目顺序与时间戳，确保相同源码可复现完全一致的 SHA-256，并在打包期校验入口 JS 语法）：

```text
my.source-1.0.0.plipx
├── manifest.json   # 声明插件元信息、能力、域名白名单与认证方式
└── index.js        # 入口脚本（CommonJS `module.exports = { ... }`）
```

参考官方示例包：
- 书源参考：[src/plugins/zlib/source-package/](../../src/plugins/zlib/source-package/manifest.json)（`plip.zlib`）
- 媒体源参考：[src/plugins/youtube/source-package/](../../src/plugins/youtube/source-package/manifest.json)（`plip.youtube`）

---

## 2. `manifest.json` 规范

```json
{
  "id": "vendor.my-source",
  "name": "My Book Source",
  "version": "1.0.0",
  "minAppVersion": "1.0.2",
  "platforms": ["desktop", "android", "ios"],
  "capabilities": ["book-search", "book-download"],
  "domains": ["api.example.com"],
  "assetDomains": ["*.cdn.example.com"],
  "urlMatchPatterns": ["https://*.example.com/*"],
  "auth": {
    "type": "form",
    "fields": [
      { "name": "email", "type": "email", "label": "Email" },
      { "name": "password", "type": "password", "label": "Password" }
    ]
  },
  "settings": [
    {
      "key": "databaseId",
      "type": "text",
      "label": "Database ID",
      "required": true
    },
    {
      "key": "apiToken",
      "type": "secret",
      "label": "API Token",
      "required": true
    }
  ],
  "locales": {
    "zh-CN": { "name": "我的书源", "email": "邮箱", "password": "密码" }
  },
  "entry": "index.js"
}
```

### 字段安全约束
- `id`：匹配 `^[a-z0-9][a-z0-9._-]{1,63}$`。
- `capabilities`：允许 `book-search`、`book-download`、`media-resolve`、`media-collection`、`media-subtitles`、`dictionary-lookup`、`export-target`。
- `domains`：所有 `host.http.fetch` 请求均强制 HTTPS、屏蔽内网/回环 IP（防 SSRF），并校验目标主机在 `domains` 白名单中。
- `assetDomains`：封面等静态图片抓取白名单，**永不携带 Cookie**（单张 ≤ 2 MB，校验图片 MIME）。
- `urlMatchPatterns`：Chrome 风格 HTTPS Match Pattern（仅支持 `https://` 与简单 `*` 通配，杜绝正则 ReDoS），用于将书架粘贴的链接路由至对应 `media-resolve` 插件。
- `auth`：支持 `"none"`、`"form"` 或 `"webview-cookies"`（`loginUrl`、`cookieDomains`、`signedInCookies`、`allowBrowserCookieImport?`）。其中 `webview-cookies` 已在 **桌面端、Android 与 iOS** 统一支持宿主内嵌 WebView 登录，捕获的 Cookie 会严格按 `cookieDomains` 与 `domains` 过滤并写入该插件的加密凭据库（从本地浏览器同步仅限桌面端）。
- `settings`（可选，最多 32 项）：声明式插件设置项，由宿主在「设置 → 插件」中自动渲染配置抽屉，支持 `text`、`url`、`boolean`、`number`、`select`（需非空 `options`）与 `secret`。
  - `key` 仅允许 `^[A-Za-z][A-Za-z0-9._-]{0,63}$` 且不可重复；`secret` 项不支持 `default`。
  - `secret` 类型的密钥**只写进宿主 Rust AES-256-GCM 加密库**，绝不向插件 JS 暴露明文，只能通过 `host.http.fetch` 的声明式 `auth` 由宿主代为注入请求头。

---

## 3. 沙箱运行时与宿主 RPC

入口脚本运行在隔离的 Web Worker 沙箱中（屏蔽 `fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`、`importScripts`、`WebTransport` 等），通过全局 `host` 对象调用宿主受控 RPC。

> [!IMPORTANT]
> **禁用的语法与能力**：入口脚本不得出现 `import(...)` 或 `import.meta`（含字符串/注释中的字面量，属保守拦截；`obj.import()` 这类属性名不受影响），否则打包脚本报错、宿主拒绝加载（`plugin_forbidden_syntax`）。脚本加载后 `eval`、`Function` 及函数构造器（`(function(){}).constructor` 等）均不可用，`setTimeout` / `setInterval` 仅接受函数参数。请把全部逻辑打包进单一入口文件。

宿主 RPC：

| 接口 | 说明 |
| :--- | :--- |
| `host.http.fetch(req)` | 发起白名单 HTTPS 请求（支持 `GET` / `POST` / `PUT` / `PATCH` / `DELETE` / `HEAD`，响应 ≤ 4 MB）；默认 `redirect: 'deny'`；宿主自动按精确 `origin` 注入加密保管的 Cookie，并支持声明式 `auth` 鉴权（见下表）；响应中的 `Set-Cookie` 由宿主吸收加密保存，**绝不透传给脚本**。 |
| `host.auth.getSession()` / `saveSession(meta)` / `clearSession()` | 读写非敏感会话展示信息（如登录邮箱/用户名）。 |
| `host.auth.hasCookies()` / `clearCookies()` | 查询或清除当前插件的加密 Cookie 保管库（不可读取明文）。 |
| `host.storage.get(key)` / `set(key, value)` / `remove(key)` | 按 `plugin:<id>:<key>` 隔离的 SQLite 轻量 KV 存储（单值 ≤ 256 KB）。 |
| `host.settings.get(key)` / `getAll()` / `hasSecret(key)` | 只读访问用户在宿主设置抽屉中保存的插件配置：`get` / `getAll` 仅返回非 `secret` 字段（未填写时回退至 `manifest.settings[].default`）；`hasSecret(key)` 仅返回该密钥是否已配置（布尔值），**绝不返回密钥明文**。 |
| `host.log.info / warn / error` | 受限日志输出。 |

#### `host.http.fetch` 声明式鉴权（`req.auth`）

插件通过 `req.auth` 指示 Rust 宿主在发出请求前代为注入敏感请求头，密钥与 Cookie 明文始终不离开 Rust 侧：

| `auth.kind` | 参数 | 宿主注入行为 |
| :--- | :--- | :--- |
| `sapisidhash` | `{ kind: 'sapisidhash', origin }` | 使用该插件对应 `origin` 的托管 Cookie 计算 `SAPISIDHASH` `Authorization` 头。 |
| `bearer` | `{ kind: 'bearer', secretKey }` | 读取 `manifest.settings` 中声明为 `secret` 的 `secretKey`，注入 `Authorization: Bearer <secret>`。 |
| `basic` | `{ kind: 'basic', secretKey, usernameKey? }` | 读取 `secretKey` 与可选的非密钥设置项 `usernameKey`（若提供则拼接 `username:secret`），Base64 编码后注入 `Authorization: Basic <encoded>`。 |
| `header` | `{ kind: 'header', headerName, secretKey, prefix? }` | 校验 `headerName` 非敏感传输头（禁止 `Cookie`/`Host`/`Origin`/`Content-Length` 等）后，注入 `<headerName>: <prefix><secret>`。 |

### 容错、停用与生命周期
- **熔断与假死终止**：连续超时（默认 15 秒）或崩溃达到 3 次后，运行时自动熔断并销毁 Worker，用户可在界面一键重置恢复。调用超时后，宿主会向 Worker 发送一次存活探测（1 秒内必须应答）：若插件只是在等待 `host.http` 等异步 I/O，Worker 保留；若陷入同步死循环导致事件循环无应答，宿主**立即终止该 Worker**（错误码 `plugin_hung`），下次调用自动重建沙箱。请避免长时间同步计算。
- **不卸载停用**：用户可在「设置 → 插件」一键停用/启用任意已安装插件（保留插件目录、配置与凭据，停用期间宿主拒绝其 Worker 执行与 HTTP/下载调用）。
- **UI 错误边界**：宿主在插件主视图、阅读器插件抽屉与插件管理面板均包裹了 `PluginErrorBoundary`，单个插件视图异常不会拖垮宿主主界面。
- **插件诊断与日志面板**：在「设置 → 插件 → 已安装」中点击任意插件的「诊断」，可实时查看该插件的沙箱状态（待机 / 运行中 / 已熔断暂停）、连续失败计数、已导出方法、`host.log` 输出、方法调用耗时与错误码、以及脱敏后的网络请求主机/状态码/耗时，支持一键重启沙箱、解除熔断与复制纯文本诊断报告。所有日志仅保存在当前会话内存的环形缓冲区中（每插件上限 200 条），并自动脱敏过滤 Bearer/Basic 令牌、Cookie、密钥参数与私密书上下文。

---

## 4. 导出方法契约

### 书源插件（`book-search` / `book-download`）
- `search({ query, page })` → `{ items: SourceBookItem[], hasNext: boolean, totalPages?: number }`
- `resolveDownload({ externalId, item })` → `{ ok: true, url, headers?, fileName, format? }` 或 `{ ok: false, errorCode }`（大文件下载由宿主经流式落盘命令拉取至临时目录，上报实时下载进度并支持中途取消，上限 256 MB，不经过 JS 沙箱内存）
- 可选认证方法（`auth.type === "form"`）：`login(form)`、`logout()`、`account()`

### 媒体源插件（`media-resolve` / `media-collection` / `media-subtitles`）
- `resolveMedia(url)` → `{ externalId, title, author?, duration?, coverUrl?, restricted?, playable, captionTracks? }`
  - `playable` 支持 `{ kind: 'embed', url }`、`{ kind: 'stream', url }`（仅公网 HTTPS 直链）或 `{ kind: 'download-required' }`。
  - **合集回退契约**：用户粘贴匹配 `urlMatchPatterns` 的链接时，宿主先调用 `resolveMedia(url)`；当链接指向合集（播放列表/频道）而非单个视频时，`resolveMedia(url)` **必须抛出 `new Error('invalid_response')`**，若插件声明了 `media-collection` 能力，宿主会自动回退调用 `resolveCollection(url)`。
- `resolveCollection(url)` → `{ externalId, kind, title, author?, coverUrl?, items }`
  - 宿主按 `col_<pluginId>_<externalId>` 生成跨设备稳定合集 ID（`plip.youtube` 兼容原有 `col_ytc_*` / `col_ytp_*`）。
  - 若主接口暂未返回条目，插件可在内部执行降级抓取（如 `plip.youtube` 播放列表回退至 InnerTube `next`、频道回退至公开 Atom RSS）；最终仍无条目时返回 `items: []`，宿主会引导用户后续刷新媒体源重新读取。
- `fetchCaptions({ trackId })` → `Array<{ start, end, text }>`（其中 `trackId` 对应 `captionTracks[].id`；无可用字幕或返回空数组时，宿主自动按平台能力走本地 ASR 转写或提示桌面端生成）
- 可选订阅方法：`listSubscriptions()`、`listChannelPlaylists(url)`

### 外部词典插件（`dictionary-lookup`）
- 接入位置：阅读器划词查词抽屉（`WordLookupDrawer`）中与宿主内置词典并行展示，用户可点击标签切换查看各已启用词典插件的释义。
- `lookup({ term, sourceLanguage, targetLanguage })` → `DictionaryLookupResult | null`：
  ```ts
  interface DictionaryLookupResult {
    phonetic?: string;
    audioUrl?: string; // 仅接受公网 HTTPS 链接
    meanings: Array<{
      partOfSpeech?: string;
      definitions: Array<{ definition: string; example?: string }>;
    }>;
    attribution?: string;
    sourceUrl?: string;
  }
  ```
- **隐私边界**：私密书（`book.isPrivate === true`）在宿主侧**硬拦截**，绝不会将选词发送至任何外部词典插件。

### 笔记导出目标插件（`export-target`）
- 接入位置：笔记中心与阅读器笔记抽屉的导出动作（如同步到 Notion / Readwise / Flomo / WebDAV 等外部服务）。
- `exportNotes({ book, annotations, bookmarks, markdown })` → `{ ok: boolean, message?: string, url?: string, errorCode?: SourceErrorCode }`：
  - `book`：`{ id, title, author?, format? }`
  - `annotations`：`Array<{ id, quote, chapterTitle?, color?, thoughts: Array<{ id, content, isAi?, createdAt }>, createdAt, updatedAt }>`
  - `bookmarks`：`Array<{ id, chapterTitle?, excerpt?, createdAt }>`
  - `markdown`：宿主预渲染的完整 Markdown 文本。
- 推荐配合 `manifest.settings`（声明 `secret` 类型 API Token 与数据库/目标 ID）和 `host.http.fetch` 的 `POST` / `PUT` / `PATCH` / `DELETE` + `auth: { kind: 'bearer' | 'basic' | 'header', ... }` 完成写入。
- **隐私边界**：私密书（`book.isPrivate === true`）在宿主侧**硬拦截**，绝不会将私密书及其标注导出给任何外部插件。

---

## 5. 打包 `.plipx` 与公开托管静态插件源（`registry.json`）

> [!NOTE]
> Plip 客户端代码**不硬编码任何插件市场地址**，保持应用本身中立且完全不影响 App Store 审核。插件包与 `registry.json` 只需作为纯静态文件托管在任意公网 HTTPS 地址上，由用户自主订阅。

### 一键打包全部官方示例插件并生成 `registry.json` 与浏览页
```bash
pnpm plugins:build -- \
  --base-url https://plip.ycheung.cn/plugins \
  --name "Plip Plugins" \
  --out packages/plugins
```

#### Ed25519 插件签名与验签（可选，强烈推荐正式源启用）
1. 生成 Ed25519 密钥对（私钥妥善保存在本地或 CI Secret，切勿提交到仓库）：
   ```bash
   node scripts/plugin-signing.mjs keygen --key-id plip-official-2026 --out ./plip-signing.pem
   ```
2. 发布时通过 `--sign-key`（或环境变量 `PLIP_PLUGIN_SIGNING_KEY` / `PLIP_PLUGIN_SIGNING_KEY_FILE`）与 `--key-id` 为 `registry.json` 中的每个 `.plipx` 写入 Ed25519 签名与 `publicKeys`：
   ```bash
   node --import ./scripts/ts-resolve-register.mjs scripts/publish-plugins.mjs \
     --base-url https://plip.ycheung.cn/plugins \
     --sign-key ./plip-signing.pem \
     --key-id plip-official-2026
   ```
3. 签名载荷采用域隔离格式 `plip-plugin-v1\n<id>\n<version>\n<sha256_hex>`。Rust 宿主在暂存校验期使用 `ring::signature::ED25519` 强制验签：
   - 匹配编译期固定公钥（`PLIP_OFFICIAL_PLUGIN_SIGNING_KEY_ID` + `PLIP_OFFICIAL_PLUGIN_SIGNING_PUBKEY`）→ 显示「**官方签名已验证**」（禁止被第三方公钥冒充）；
   - 匹配 `registry.json` 附带的发布者公钥 → 显示「**来源签名已验证**」；
   - 无签名 → 显示「**未签名插件包，安装前请确认来源可信**」；
   - 任何签名格式错误、载荷不匹配或篡改 → **直接拒绝安装**（`invalid_signature`）。

该命令会自动扫描 `src/plugins/*/source-package/manifest.json`：
1. 确定性打包并校验所有 `.plipx` 归档（写入 `packages/plugins/*.plipx`，强制检查宿主大小/文件数上限与入口 JS 语法）；
2. 生成含精确 `sha256` 与 `sizeBytes` 的 `packages/plugins/registry.json`（校验每个归档含入口脚本、拒绝重复 `id@version`、禁止丢弃无效条目）；
3. 生成零外部依赖的静态目录页 `packages/plugins/index.html`（展示能力与支持平台徽标，可直接复制 `registry.json` 地址或下载单个 `.plipx`）。

如需单独打包或仅重建索引，也可直接调用底层脚本：
```bash
# 打包单个插件
node --import ./scripts/ts-resolve-register.mjs scripts/pack-plipx.mjs \
  src/plugins/zlib/source-package packages/plugins

# 仅根据目录内已有 .plipx 重建 registry.json
node --import ./scripts/ts-resolve-register.mjs scripts/build-plugin-registry.mjs \
  packages/plugins https://your-host.example.com/plip-plugins "My Plugin Source"
```

### 发布方式 A：零成本托管到 GitHub Releases（推荐快速上线）
仓库已内置手动工作流 [`.github/workflows/plugins.yml`](../../.github/workflows/plugins.yml)：
1. 在 GitHub 仓库的 **Actions → Publish Plugin Source → Run workflow** 中触发；
2. 默认发布到独立 Tag `plugins-latest`（使用 `--latest=false`，不会覆盖主程序版本 Release），分两步先上传全部 `.plipx` 归档、再上传 `registry.json`，避免索引领先于安装包落地；
3. 发布完成后即可获得公开 HTTPS 订阅源：
   - `https://github.com/<owner>/<repo>/releases/download/plugins-latest/registry.json`（Plip 宿主会自动安全跟随 GitHub Releases 的公网 HTTPS 重定向）。

### 发布方式 B：自有域名静态托管（如 `https://plip.ycheung.cn/plugins/`）
1. 将 [`server/deploy/plip.ycheung.cn.conf`](../../server/deploy/plip.ycheung.cn.conf) 中的 `/plugins/` 静态路由配置（含 `X-Content-Type-Options: nosniff` 与分级 `Cache-Control`）同步至服务器并 `nginx -t && systemctl reload nginx`（只需配置一次）；
2. 本地执行一键发布脚本（先安装新 `.plipx`，原子发布 `index.html` / `registry.json`，并保留被替换的旧 `.plipx` 超过缓存窗口后再清理）：
   ```bash
   bash scripts/deploy-plip-plugins.sh
   ```
3. 发布完成后获得：
   - 浏览器目录页：`https://plip.ycheung.cn/plugins/`
   - Plip 插件源订阅地址：`https://plip.ycheung.cn/plugins/registry.json`

用户在 Plip 的 **设置 → 插件 → 插件源（`registry.json`）** 中粘贴上述 `registry.json` 链接，即可浏览插件列表、检查版本更新，并在经过 **SHA-256 强制校验与权限确认卡** 后安全安装。
