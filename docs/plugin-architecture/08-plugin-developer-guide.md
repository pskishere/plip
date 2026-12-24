# `.plipx` 外部内容源插件开发与发布指南

本文档面向希望为 Plip 编写或托管第三方内容源包（书源 / 媒体源）的开发者。

> [!IMPORTANT]
> - 外部 `.plipx` 插件仅在**非 App Store 原生端**（macOS / Windows / Linux / Android 侧载版 / 非 App Store iOS 版）运行；App Store 渠道构建在编译期与打包期会静态裁剪全部外部插件代码。
> - 视频播放、后台播放、`ffmpeg` / `yt-dlp`、本地 ASR 转写、内嵌登录 WebView、加密 Cookie 保管与数据库/云同步均由 Plip 宿主统一提供，插件只需实现轻协议解析。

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
  "locales": {
    "zh-CN": { "name": "我的书源", "email": "邮箱", "password": "密码" }
  },
  "entry": "index.js"
}
```

### 字段安全约束
- `id`：匹配 `^[a-z0-9][a-z0-9._-]{1,63}$`。
- `capabilities`：仅允许 `book-search`、`book-download`、`media-resolve`、`media-collection`、`media-subtitles`。
- `domains`：所有 `host.http.fetch` 请求均强制 HTTPS、屏蔽内网/回环 IP（防 SSRF），并校验目标主机在 `domains` 白名单中。
- `assetDomains`：封面等静态图片抓取白名单，**永不携带 Cookie**（单张 ≤ 2 MB，校验图片 MIME）。
- `urlMatchPatterns`：Chrome 风格 HTTPS Match Pattern（仅支持 `https://` 与简单 `*` 通配，杜绝正则 ReDoS），用于将书架粘贴的链接路由至对应 `media-resolve` 插件。
- `auth`：支持 `"none"`、`"form"` 或 `"webview-cookies"`（`loginUrl`、`cookieDomains`、`signedInCookies`）。

---

## 3. 沙箱运行时与宿主 RPC

入口脚本运行在隔离的 Web Worker 沙箱中（屏蔽 `fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`、`importScripts`、`WebTransport` 等），通过全局 `host` 对象调用宿主受控 RPC。

> [!IMPORTANT]
> **禁用的语法与能力**：入口脚本不得出现 `import(...)` 或 `import.meta`（含字符串/注释中的字面量，属保守拦截；`obj.import()` 这类属性名不受影响），否则打包脚本报错、宿主拒绝加载（`plugin_forbidden_syntax`）。脚本加载后 `eval`、`Function` 及函数构造器（`(function(){}).constructor` 等）均不可用，`setTimeout` / `setInterval` 仅接受函数参数。请把全部逻辑打包进单一入口文件。

宿主 RPC：

| 接口 | 说明 |
| :--- | :--- |
| `host.http.fetch(req)` | 发起白名单 HTTPS 请求（≤ 4 MB 响应）；默认 `redirect: 'deny'`；宿主自动按精确 `origin` 注入加密保管的 Cookie，并支持声明式 `auth: { kind: 'sapisidhash', origin }` 签名；响应中的 `Set-Cookie` 由宿主吸收加密保存，**绝不透传给脚本**。 |
| `host.auth.getSession()` / `saveSession(meta)` / `clearSession()` | 读写非敏感会话展示信息（如登录邮箱/用户名）。 |
| `host.auth.hasCookies()` / `clearCookies()` | 查询或清除当前插件的加密 Cookie 保管库（不可读取明文）。 |
| `host.storage.get(key)` / `set(key, value)` / `remove(key)` | 按 `plugin:<id>:<key>` 隔离的 SQLite 轻量 KV 存储（单值 ≤ 256 KB）。 |
| `host.log.info / warn / error` | 受限日志输出。 |

连续超时（默认 15 秒）或崩溃达到 3 次后，运行时自动熔断并销毁 Worker，用户可在界面一键重置恢复。

调用超时后，宿主会向 Worker 发送一次存活探测（1 秒内必须应答）：若插件只是在等待 `host.http` 等异步 I/O，Worker 保留；若插件陷入同步死循环导致事件循环无法应答，宿主**立即终止该 Worker**（错误码 `plugin_hung`，对用户呈现为超时），下次调用自动重建沙箱。请避免长时间同步计算，耗时逻辑应拆分为异步步骤。

---

## 4. 导出方法契约

### 书源插件（`book-search` / `book-download`）
- `search({ query, page })` → `{ items: SourceBookItem[], hasNext: boolean, totalPages?: number }`
- `resolveDownload({ externalId, item })` → `{ ok: true, url, headers?, fileName, format? }` 或 `{ ok: false, errorCode }`（大文件下载由宿主直接流式拉取，上限 256 MB，不经过 JS 沙箱内存）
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
