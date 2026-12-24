# `.plipx` 外部内容源插件开发与发布指南

本文档面向希望为 Plip 编写或托管第三方内容源包（书源 / 媒体源）的开发者。

> [!IMPORTANT]
> - 外部 `.plipx` 插件仅在**非 App Store 原生端**（macOS / Windows / Linux / Android 侧载版）运行；App Store 渠道构建在编译期与打包期会静态裁剪全部外部插件代码。
> - 视频播放、后台播放、`ffmpeg` / `yt-dlp`、本地 ASR 转写、内嵌登录 WebView、加密 Cookie 保管与数据库/云同步均由 Plip 宿主统一提供，插件只需实现轻协议解析。

---

## 1. 插件包结构

`.plipx` 是标准 ZIP 压缩包（≤ 8 MB，解压后 ≤ 16 MB，≤ 128 个文件，禁止路径穿越与符号链接）：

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

入口脚本运行在隔离的 Web Worker 沙箱中（屏蔽 `fetch`、`XMLHttpRequest`、`WebSocket`、`EventSource`、`importScripts`），通过全局 `host` 对象调用宿主受控 RPC：

| 接口 | 说明 |
| :--- | :--- |
| `host.http.fetch(req)` | 发起白名单 HTTPS 请求（≤ 4 MB 响应）；默认 `redirect: 'deny'`；宿主自动按精确 `origin` 注入加密保管的 Cookie，并支持声明式 `auth: { kind: 'sapisidhash', origin }` 签名；响应中的 `Set-Cookie` 由宿主吸收加密保存，**绝不透传给脚本**。 |
| `host.auth.getSession()` / `saveSession(meta)` / `clearSession()` | 读写非敏感会话展示信息（如登录邮箱/用户名）。 |
| `host.auth.hasCookies()` / `clearCookies()` | 查询或清除当前插件的加密 Cookie 保管库（不可读取明文）。 |
| `host.storage.get(key)` / `set(key, value)` / `remove(key)` | 按 `plugin:<id>:<key>` 隔离的 SQLite 轻量 KV 存储（单值 ≤ 256 KB）。 |
| `host.log.info / warn / error` | 受限日志输出。 |

连续超时（默认 15 秒）或崩溃达到 3 次后，运行时自动熔断并销毁 Worker，用户可在界面一键重置恢复。

---

## 4. 导出方法契约

### 书源插件（`book-search` / `book-download`）
- `search({ query, page })` → `{ items: SourceBookItem[], hasNext: boolean, totalPages?: number }`
- `resolveDownload({ externalId, item })` → `{ ok: true, url, headers?, fileName, format? }` 或 `{ ok: false, errorCode }`（大文件下载由宿主直接流式拉取，上限 256 MB，不经过 JS 沙箱内存）
- 可选认证方法（`auth.type === "form"`）：`login(form)`、`logout()`、`account()`

### 媒体源插件（`media-resolve` / `media-collection` / `media-subtitles`）
- `resolveMedia(url)` → `{ externalId, title, author?, duration?, coverUrl?, restricted?, playable, captionTracks? }`
  - `playable` 支持 `{ kind: 'embed', url }`、`{ kind: 'stream', url }`（仅公网 HTTPS 直链）或 `{ kind: 'download-required' }`。
- `resolveCollection(url)` → `{ externalId, kind, title, author?, coverUrl?, items }`
- `fetchCaptions({ trackId })` → `Array<{ start, end, text }>`

---

## 5. 打包 `.plipx` 与生成去中心化 `registry.json`

### 打包单个插件
```bash
node --import ./scripts/ts-resolve-register.mjs scripts/pack-plipx.mjs \
  src/plugins/zlib/source-package packages/plugins
```

### 生成静态插件源索引 `registry.json`
将所有 `.plipx` 包放入同一目录后运行：
```bash
node --import ./scripts/ts-resolve-register.mjs scripts/build-plugin-registry.mjs \
  packages/plugins https://your-host.example.com/plip-plugins "My Plugin Source"
```

该脚本会自动校验每个包内的 `manifest.json` 并写入精确的 `sha256` 与 `sizeBytes`。将目录内的 `*.plipx` 与 `registry.json` 上传至任意公网 HTTPS 静态空间（GitHub Releases / GitHub Pages / Cloudflare R2 等）即可。

用户在 Plip 的 **设置 → 知识库 → 扩展插件 → 插件源（`registry.json`）** 中粘贴该 `registry.json` 链接，即可浏览插件列表、检查版本更新，并在经过 **SHA-256 强制校验与权限确认卡** 后安全安装。
