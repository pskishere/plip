# Plip 插件开发文档（Plugin Development Guide）

> **语言 / Language:** [English](./README.en.md) · **简体中文**

本文档面向希望为 Plip 编写、测试并发布第三方 **`.plipx` 外部内容源插件**（书源 `book-search`/`book-download`、媒体源 `media-resolve`/`media-collection`/`media-subtitles`、外部划词词典 `dictionary-lookup`、笔记导出目标 `export-target`）的开发者。官方插件目录位于 [plip.ycheung.cn/plugins/](https://plip.ycheung.cn/plugins/)（分发官方模块化功能 `plip.ai` 与 `plip.notes`），第三方内容源插件由各自独立仓库维护并通过去中心化静态 `registry.json` 或 `github:<owner>/<repo>` 订阅安装。

Plip 的核心原则是**「宿主负责重能力与原生 UI，第三方插件专注轻协议解析」**：
- **宿主统一提供**：电子书/PDF/漫画/网页阅读器、音视频播放器与后台播放、本地 ASR 转写、桌面与移动三端内嵌登录 WebView、凭据/密钥加密托管、大文件流式下载、本地数据库、WebDAV 云同步，以及全部原生风格界面。
- **插件只需关注**：用单一 CommonJS `index.js` + `manifest.json` 实现站点搜索、链接解析、词典查询或笔记导出协议，零构建依赖即可打包为 `.plipx` 归档，经 SHA-256 与 Ed25519 签名校验后，通过去中心化的静态 `registry.json` 插件源订阅更新。

> [!NOTE]
> **关于自定义 React UI / Feature 插件**：Plip 仓库内的官方功能模块（`plip.notes`、`plip.ai`）采用 `kind: "feature"` 在主 WebView 运行时加载。受限于当前安全与信任边界治理（详见 [09 · 插件化合理性评审与优化路线](../plugin-architecture/09-architecture-review-and-roadmap.md)），自定义 React UI 插件**暂不对第三方开放**；仓库内一方维护者请参阅内部参考 [10 · 一方受信任 Feature 插件与 UI 维护指南](../plugin-architecture/10-internal-feature-plugins-guide.md)。

---

## 文档导航

| 文档 | 内容摘要 |
| :--- | :--- |
| [manifest.json 规范、宿主 UI 与安全模型](./manifest-and-security.md) | 完整字段与校验规则、图标（单色 SVG 着色）与多语言、声明式 `settings` 与 `auth` 表单、宿主托管 UI 落点、隐私隔离边界、沙箱纵深防御与全平台配额上限 |
| [外部内容源插件开发指南（Source Plugins）](./source-plugins.md) | Web Worker 沙箱运行时、`host.*` RPC 与声明式鉴权、标准错误码、书源 / 媒体源 / 划词词典 / 笔记导出四大契约与完整示例、Web 与原生端能力对照、容错与熔断 |
| [测试、诊断、签名与发布指南](./testing-and-publishing.md) | 单元测试编写、内置插件诊断面板与排障、确定性 `.plipx` 打包、Ed25519 签名原理与验签分级、`registry.json` 规范、GitHub Releases 与自有静态源发布 |

> 若想了解 Plip 插件化架构的历史调研、范围收敛与后续安全路线，请参阅 [插件化架构设计文档](../plugin-architecture/README.md)。

---

## 一、支持开发的 4 类外部插件能力

| 插件类型 | 声明 `capabilities` | 宿主自动提供的 UI 与交互 | 官方参考实现 |
| :--- | :--- | :--- | :--- |
| **书源** | `book-search`、`book-download` | 独立工作区标签页、书架紧凑搜索入口、命令面板、封面展示、登录表单、大文件流式下载与自动入库，并**自动联动 AI 助手**（对话搜书与一键下载导入书架） | 第三方社区插件（见 [source-plugins.md](./source-plugins.md#1-书源插件book-search--book-download)） |
| **媒体源** | `media-resolve`、`media-collection`、`media-subtitles` | 书架顶部媒体源按钮、粘贴 URL 自动路由、订阅频道/播放列表抽屉、三端 WebView 登录、播放器/后台播放/本地 ASR 回退 | 第三方社区插件（见 [source-plugins.md](./source-plugins.md#2-媒体源插件media-resolve--media-collection--media-subtitles)） |
| **外部词典** | `dictionary-lookup` | 阅读器划词查词抽屉（`WordLookupDrawer`）中的并行词典标签页、音标与朗读按钮、释义例句卡片，并**自动联动 AI 助手**查词 | 见[下方快速入门](#三5-分钟快速入门编写第一个-plipx-插件) |
| **笔记导出目标** | `export-target` | 笔记中心与阅读器笔记抽屉的导出菜单项、配置抽屉（含 `secret` Token 加密托管）、结果 Toast 与远程链接跳转，并**自动联动 AI 助手**导出非私密书籍笔记 | 见 [source-plugins.md](./source-plugins.md#4-笔记导出目标插件export-target) |

---

## 二、平台与渠道支持矩阵

| 运行平台 / 渠道 | 外部 `.plipx` Source 插件 | 说明 |
| :--- | :---: | :--- |
| **Desktop**（macOS / Windows / Linux 独立分发） | ✅ | 完整支持内嵌 WebView 登录、本地浏览器 Cookie 导入、Rust AES-256-GCM 凭据库、流式落盘下载 |
| **Android**（侧载 APK） | ✅ | 支持内嵌 WebView 登录、Rust 加密凭据库、流式下载；不支持桌面浏览器 Cookie 导入 |
| **iOS**（非 App Store 构建） | ✅ | 支持内嵌 WebView 登录、Rust 加密凭据库、流式下载 |
| **Web 阅读器** | ✅ | 插件须在 `platforms` 中包含 `"web"`；运行在浏览器 Web Worker，通过同源 `/api/plugin/*` 代理转发受控 HTTPS 请求，数据存于 IndexedDB；不支持 `webview-cookies` 与 `sapisidhash` |
| **App Store 渠道**（`mode === 'app-store'`） | ❌ | 编译期与打包期静态裁剪全部外部插件加载代码 |

---

## 三、5 分钟快速入门：编写第一个 `.plipx` 插件

下面以一个极简的**外部划词词典插件**（`demo.free-dict`）为例，演示从编写代码到本地联调的完整流程。

### 1. 创建插件目录与文件

新建目录 `demo-dict/source-package/`（放在仓库外任意目录，或仓库内 `src/plugins/demo-dict/source-package/`）：

```text
demo-dict/source-package/
├── manifest.json   # 插件元数据、能力、域名白名单与多语言
├── icon.svg        # 可选，推荐单色 SVG（自动适配深浅色主题）
└── index.js        # 单一 CommonJS 入口文件
```

**`manifest.json`**：

```json
{
  "id": "demo.free-dict",
  "name": "Free Dictionary",
  "version": "1.0.0",
  "minAppVersion": "1.0.2",
  "platforms": ["desktop", "android", "ios", "web"],
  "capabilities": ["dictionary-lookup"],
  "domains": ["api.dictionaryapi.dev"],
  "locales": {
    "zh-CN": {
      "name": "英文免费词典",
      "description": "划词时查询英文音标、释义与例句"
    },
    "en": {
      "name": "Free Dictionary",
      "description": "Look up English definitions, phonetics, and examples"
    }
  },
  "entry": "index.js",
  "icon": "icon.svg"
}
```

**`icon.svg`**（使用 `currentColor` 或 `#000000` 的单色 SVG，宿主会自动随主题着色）：

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
  <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20"/>
  <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z"/>
</svg>
```

**`index.js`**：

```js
module.exports = {
  async lookup({ term, sourceLanguage }) {
    const word = String(term || '').trim();
    if (!word) return null;
    if (sourceLanguage && !String(sourceLanguage).toLowerCase().startsWith('en')) {
      return null;
    }

    const res = await host.http.fetch({
      url: `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`,
      method: 'GET',
      headers: { accept: 'application/json' },
      redirect: 'deny',
    });
    if (res.status === 404) return null;
    if (res.status === 429) throw new Error('rate_limited');
    if (res.status < 200 || res.status >= 300) throw new Error('unavailable');

    let data;
    try {
      data = JSON.parse(res.bodyText);
    } catch {
      throw new Error('invalid_response');
    }
    const entry = Array.isArray(data) ? data[0] : null;
    if (!entry) return null;

    const audio = (entry.phonetics || []).find(
      (p) => typeof p.audio === 'string' && p.audio.startsWith('https://'),
    );
    const meanings = (entry.meanings || []).map((m) => ({
      ...(m.partOfSpeech ? { partOfSpeech: String(m.partOfSpeech) } : {}),
      definitions: (m.definitions || [])
        .filter((d) => d && d.definition)
        .map((d) => ({
          definition: String(d.definition),
          ...(d.example ? { example: String(d.example) } : {}),
        })),
    }));

    return {
      ...(entry.phonetic ? { phonetic: String(entry.phonetic) } : {}),
      ...(audio ? { audioUrl: audio.audio } : {}),
      meanings,
      attribution: 'dictionaryapi.dev',
      ...(entry.sourceUrls?.[0] ? { sourceUrl: String(entry.sourceUrls[0]) } : {}),
    };
  },
};
```

### 2. 打包为 `.plipx` 并校验

在 Plip 仓库根目录运行内置打包脚本（要求 Node.js 24 与 pnpm 12.23.0）：

```bash
# 打包单个插件目录到 packages/plugins/
node --import ./scripts/ts-resolve-register.mjs scripts/pack-plipx.mjs \
  ./demo-dict/source-package packages/plugins

# 生成本地索引 packages/plugins/registry.json（供本地开发市场自动发现）
node --import ./scripts/ts-resolve-register.mjs scripts/build-plugin-registry.mjs \
  packages/plugins https://example.com/plip-plugins "Local Dev Plugins"
```

打包器会自动校验 `manifest.json` 全部字段、文件数与体积上限、图标安全性、JS 语法以及禁用语法（`import()` / `import.meta`）。

### 3. 本地开发联调

开发模式（`pnpm dev` 或 `pnpm app:dev`）内置了**本地开发市场**（`dev://workspace/packages/plugins`），无需搭建公网 HTTPS 服务器即可测试完整安装与更新流程：

1. 将打包产物与 `registry.json` 输出到仓库的 `packages/plugins/`；
2. 启动 `pnpm dev`（Web 端）或 `pnpm app:dev`（Tauri 原生端）；
3. 打开 **设置 → 插件**，可直接在市场列表看到本地开发市场的插件包（同版本号时优先显示本地开发市场），也可以点击「从本地安装 `.plipx`」直接导入单个归档；
4. 安装后打开任意非私密书划词，即可在查词抽屉看到新词典标签页；并在 **设置 → 插件 → 已安装 → 诊断** 中实时查看方法耗时、脱敏网络状态与 `host.log` 输出。

> [!NOTE]
> 本地开发市场接口在正式发布构建中会被完全编译剔除，不影响生产环境的 HTTPS 与 SSRF 安全约束。
