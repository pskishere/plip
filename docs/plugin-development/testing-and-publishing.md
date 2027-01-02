# 测试、诊断、签名与发布指南

本文档说明如何为 Plip 外部内容源插件（`.plipx`）编写单元测试、使用内置诊断面板定位问题、构建确定性 `.plipx` 归档、理解并配置 Ed25519 签名，以及通过 GitHub Releases 或自有静态 HTTPS 服务器发布插件源（`registry.json`）。

---

## 一、编写插件自动化测试

Plip 使用 Node.js 24 原生测试运行器（`node:test` + `node:assert/strict`）搭配 TypeScript 解析钩子 `./scripts/ts-resolve-register.mjs`，无需额外测试框架。

将测试文件放在 `source-package/package.test.mjs`（打包脚本 `pack-plipx.mjs` 会自动跳过 `*.test.mjs`，不会打入 `.plipx` 归档）：

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { validateSourceManifest } from '../../../core/plugins/sourceProtocol.ts';
import { findForbiddenPluginSyntax } from '../../../core/plugins/sandboxRunner.ts';

const manifest = JSON.parse(readFileSync(new URL('./manifest.json', import.meta.url), 'utf8'));
const code = readFileSync(new URL('./index.js', import.meta.url), 'utf8');

function loadPlugin(host) {
  const mod = { exports: {} };
  return new Function('host', 'module', 'exports', `${code}\nreturn module.exports;`)(host, mod, mod.exports);
}

test('manifest 与入口语法符合宿主规范', () => {
  const validated = validateSourceManifest(manifest);
  assert.equal(validated.ok, true);
  assert.equal(findForbiddenPluginSyntax(code), null);
});

test('lookup 正确解析词典响应并处理异常', async () => {
  const plugin = loadPlugin({
    http: {
      fetch: async () => ({
        status: 200,
        url: 'https://api.dictionaryapi.dev/api/v2/entries/en/book',
        headers: {},
        bodyText: JSON.stringify([
          {
            phonetic: '/bʊk/',
            meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'A written work.' }] }],
          },
        ]),
      }),
    },
    log: { info() {}, warn() {}, error() {} },
  });

  const res = await plugin.lookup({ term: 'book', sourceLanguage: 'en', targetLanguage: 'zh-CN' });
  assert.equal(res.phonetic, '/bʊk/');
  assert.equal(res.meanings[0].definitions[0].definition, 'A written work.');
});
```

参考测试用例：
- 沙箱与协议测试：[`src/core/plugins/sandboxRunner.test.mjs`](../../src/core/plugins/sandboxRunner.test.mjs)、[`src/core/plugins/sourceProtocol.test.mjs`](../../src/core/plugins/sourceProtocol.test.mjs)
- 打包与发布测试：[`scripts/publish-plugins.test.mjs`](../../scripts/publish-plugins.test.mjs)

### 运行测试命令

```bash
# 运行单个插件测试
node --import ./scripts/ts-resolve-register.mjs --test \
  "src/plugins/<name>/source-package/*.test.mjs"

# 运行外部源插件核心、Web 代理与发布脚本测试
node --import ./scripts/ts-resolve-register.mjs --test \
  "src/plugins/**/source-package/*.test.mjs" \
  "src/core/plugins/*.test.mjs" \
  "src/lib/native/webPluginHost.test.mjs" \
  "server/plugin-proxy.test.mjs" \
  "scripts/publish-plugins.test.mjs"

# 运行全量测试与类型检查
pnpm typecheck && pnpm test
```

---

## 二、内置诊断面板与排障指南

在 Plip 应用的 **设置 → 插件 → 已安装** 中点击任意插件的 **「诊断」**，即可打开实时诊断面板：

- **运行状态**：查看沙箱健康状态（`idle` 待机 / `ready` 运行中 / `tripped` 已熔断暂停）、连续失败计数（如 `2/3`）与已导出的方法列表；
- **事件流（最多 200 条环形缓冲）**：按类别（`lifecycle` / `call` / `http` / `log`）与级别（`info` / `warn` / `error`）筛选查看方法耗时、脱敏后的 HTTP 主机/状态码/耗时，以及 `host.log` 输出；
- **一键操作**：重启沙箱、解除熔断、清空日志、复制脱敏纯文本诊断报告。

### 常见错误码速查

| 错误码 | 常见原因 | 排查方向 |
| :--- | :--- | :--- |
| `plugin_forbidden_syntax` | 入口 JS 含 `import(...)` 或 `import.meta`（包括注释/字符串中的字面量） | 关闭打包器代码分割，移除动态导入字面量 |
| `domain_not_allowed` | 请求域名不在 `manifest.domains`（或封面不在 `assetDomains`）中 | 补充对应域名或 `*.domain` 通配符并重打包 |
| `unsupported_platform` | 当前平台（`desktop`/`android`/`ios`/`web`）未列入 `manifest.platforms` | 核对目标平台并补充 `platforms` |
| `app_version_too_old` | 宿主版本低于 `manifest.minAppVersion` | 调整 `minAppVersion` 或升级 Plip |
| `undeclared_setting_secret` | `req.auth` 引用的 `secretKey` 未在 `manifest.settings` 声明为 `type: "secret"` | 在 `manifest.settings` 补齐对应 `secret` 字段 |
| `invalid_auth_header` | `req.auth` 使用了被禁止的传输头名（如 `Cookie`/`Host`）或包含非法字符 | 更换自定义头名（如 `X-API-Key`）并避免换行符 |
| `plugin_hung` | 调用超时且 1 秒存活探测无响应（Worker 陷入同步阻塞） | 检查死循环、大文本正则灾难性回溯或重计算 |
| `plugin_tripped` | 连续 3 次超时/崩溃触发熔断 | 在诊断面板定位根因修复后点击「解除熔断」 |
| `sha256_mismatch` | 下载到的 `.plipx` 与 `registry.json` 的 `sha256` 不一致 | 先上传 `.plipx` 再上传 `registry.json`，并重新生成索引 |
| `invalid_signature` | Ed25519 签名格式错误、载荷不匹配或包被篡改 | 用 `scripts/build-plugin-registry.mjs` 重新签名并核对 `publicKeys[keyId]` |

---

## 三、确定性 `.plipx` 打包脚本

所有官方打包脚本都采用固定条目排序与固定时间戳（`2025-01-01T00:00:00Z`），确保同一份源码产出**完全一致的 SHA-256**。

### 1. 打包单个插件

```bash
node --import ./scripts/ts-resolve-register.mjs scripts/pack-plipx.mjs \
  <source-package-dir> [out-dir]
```

打包时自动校验：`manifest.json` 合法性、文件数（≤ 128）、解压体积（≤ 16 MB）、归档体积（≤ 8 MB）、入口体积（≤ 2 MB）、`vm.Script` JS 语法解析、禁用语法扫描以及 `manifest.icon` 体积与 SVG 安全性；并自动跳过以 `.` 开头的文件、`*.test.mjs` 与符号链接。

### 2. 生成完整插件源（`.plipx` + `registry.json` + `index.html`）

```bash
# 为一个或多个独立插件目录生成静态插件源
node --import ./scripts/ts-resolve-register.mjs scripts/publish-plugins.mjs \
  --source ./my-plugin/source-package \
  --base-url https://your-host.example.com/plugins \
  --name "My Plip Plugins" \
  --description "Community plugins for Plip" \
  --out ./dist-plugins
```

常用参数：
- `--base-url <url>`：公开 HTTPS 根地址；
- `--out <dir>`：输出目录（默认 `packages/plugins`）；
- `--name <title>` / `--description <text>`：插件源标题与描述；
- `--source <dir>`：显式指定 `source-package` 目录（可重复传入；省略时自动扫描仓库 `src/plugins/*/source-package/`）；
- `--sign-key <pem|path>` / `--key-id <id>`：启用 Ed25519 签名；
- `--no-clean`：保留输出目录中已有的旧 `.plipx` 文件；
- `--no-html`：跳过生成静态 `index.html` 浏览页。

### 3. 仅根据已有 `.plipx` 重建 `registry.json`

```bash
node --import ./scripts/ts-resolve-register.mjs scripts/build-plugin-registry.mjs \
  packages/plugins https://your-host.example.com/plugins "My Plugin Source"
```

---

## 四、Ed25519 签名与验签（可选）

### 为什么需要签名？
- **SHA-256 只能防传输损坏**：如果托管服务器、CDN 或镜像站被篡改，攻击者可以同时替换 `.plipx` 并改写 `registry.json` 中的 `sha256`；
- **非对称签名用于防掉包与冒充**：作者仅在本地或 CI Secret 保存私钥，公开公钥；即使静态托管站被修改，没有私钥也无法伪造合法签名。对于个人本地测试或小范围自用，签名是**可选的**（未签名包仍可安装，安装卡会提示确认来源）。

### 1. 生成密钥对

```bash
node scripts/plugin-signing.mjs keygen \
  --key-id my-org-2026 \
  --out ./plip-signing.pem
```

私钥会以 `0600` 权限写出为 PKCS#8 PEM（**切勿提交到 Git 仓库**），控制台同时输出 `keyId` 与 32 字节原始公钥的 Base64（`publicKeyBase64`）。

### 2. 发布时签名

通过 `--sign-key` / `--key-id`，或环境变量 `PLIP_PLUGIN_SIGNING_KEY`（PEM 原文）/ `PLIP_PLUGIN_SIGNING_KEY_FILE`（私钥路径）+ `PLIP_PLUGIN_SIGNING_KEY_ID` 传入私钥：

```bash
node --import ./scripts/ts-resolve-register.mjs scripts/publish-plugins.mjs \
  --source ./my-plugin/source-package \
  --base-url https://your-host.example.com/plugins \
  --name "My Plip Plugins" \
  --sign-key ./plip-signing.pem \
  --key-id my-org-2026
```

### 3. 签名载荷与当前验签分级

规范化域隔离载荷（UTF-8）：

```text
plip-plugin-v1
<plugin_id>
<version>
<sha256_hex_lowercase>
```

任何签名格式错误、算法非 `ed25519` 或验签失败均直接拒绝安装（`invalid_signature`）。校验通过或未签名时，当前客户端展示三级状态：

| 验证状态 (`status`) | 判定条件与信任含义 |
| :--- | :--- |
| `verified-official` | 原生端匹配编译期固定公钥（`PLIP_OFFICIAL_PLUGIN_SIGNING_KEY_ID` + `PLIP_OFFICIAL_PLUGIN_SIGNING_PUBKEY`），且不允许被 `registry.json` 中同名 `keyId` 覆盖。 |
| `verified-publisher` | 匹配 `registry.json` 附带的 `publicKeys[keyId]` 并通过 Ed25519 校验。**注意**：来源提供的公钥仅能证明包与该公钥一致，不能单独证明发布者本身可信。 |
| `unverified` | 未附带签名（或旧版浏览器 WebCrypto 缺乏 Ed25519 支持），安装前会提示用户自行确认来源可信。 |

> [!NOTE]
> 将已安装插件的发布者公钥指纹持久化到安装记录、并在后续更新/回滚时强制校验证书一致性的机制属于 [09 号评审](../plugin-architecture/09-architecture-review-and-roadmap.md) 的 P0 待实施项。正式发布建议从第一版起保持稳定私钥，以便平滑兼容后续身份持久化校验。

---

## 五、`registry.json` 索引规范

```json
{
  "schemaVersion": 1,
  "name": "My Plugin Source",
  "description": "Optional source description",
  "updatedAt": "2026-12-27T11:04:04.508Z",
  "publicKeys": {
    "my-org-2026": "<base64-32-byte-raw-ed25519-pubkey>"
  },
  "plugins": [
    {
      "id": "vendor.my-source",
      "name": "My Source",
      "kind": "source",
      "version": "1.0.0",
      "minAppVersion": "1.0.2",
      "description": "Short description",
      "capabilities": ["dictionary-lookup"],
      "platforms": ["desktop", "android", "ios", "web"],
      "downloadUrl": "https://your-host.example.com/plugins/vendor.my-source-1.0.0.plipx",
      "sha256": "<64-char-lowercase-hex>",
      "signature": {
        "algorithm": "ed25519",
        "keyId": "my-org-2026",
        "value": "<base64-64-byte-ed25519-signature>"
      },
      "sizeBytes": 12345,
      "icon": "data:image/svg+xml;base64,...",
      "locales": {
        "zh-CN": { "name": "我的词典", "description": "简短介绍" },
        "en": { "name": "My Source", "description": "Short description" }
      }
    }
  ]
}
```

- 同一 `registry.json` 存在相同 `id` 的多个版本时，宿主按 SemVer 2.0.0 仅保留最高版本；
- 单个损坏条目会被跳过，不会破坏整个插件源；
- 客户端对 `registry.json` 做 3 分钟内存缓存，支持手动强制刷新。

---

## 六、发布插件源与用户订阅方式

### 方式 A：零成本托管到 GitHub Releases（推荐）

1. 在你的 GitHub 仓库创建独立 Release（Tag 默认建议 `plugins-latest`，使用 `--latest=false` 避免覆盖主程序 Release）；
2. **两阶段原子上传**：先上传全部 `*.plipx` 归档，确认成功后再上传 `registry.json`，避免索引领先于安装包落地导致 404；
3. 可直接参考本仓库的发布工作流 [`.github/workflows/plugins.yml`](../../.github/workflows/plugins.yml)。

用户在 Plip **设置 → 插件 → 插件源** 中支持以下任意快捷格式订阅（由 `resolvePluginSourceInput` 自动解析）：

| 用户输入格式 | 自动解析为 |
| :--- | :--- |
| `github:owner/repo` | `https://github.com/owner/repo/releases/download/plugins-latest/registry.json` |
| `github:owner/repo@v2` | `https://github.com/owner/repo/releases/download/v2/registry.json` |
| `https://github.com/owner/repo` | `https://github.com/owner/repo/releases/download/plugins-latest/registry.json` |
| `https://github.com/owner/repo/releases/tag/my-tag` | `https://github.com/owner/repo/releases/download/my-tag/registry.json` |
| `https://github.com/owner/repo/blob/main/registry.json` | `https://raw.githubusercontent.com/owner/repo/main/registry.json` |
| `https://your-host.example.com/plugins/registry.json` | 原样使用 |

### 方式 B：自有域名静态 HTTPS 托管

将 `*.plipx`、`registry.json` 与 `index.html` 部署到任意支持 HTTPS 的静态服务器或对象存储：
- 响应头添加 `X-Content-Type-Options: nosniff`；
- `registry.json` 使用短缓存（如 60 秒）或 `no-cache`，带版本号的 `.plipx` 可长期缓存；
- 发布时先原子落盘新 `.plipx`，再原子替换 `registry.json`，并保留上一版 `.plipx` 超过索引缓存窗口后再清理。

参考本仓库官方配置与脚本：[`server/deploy/plip.ycheung.cn.conf`](../../server/deploy/plip.ycheung.cn.conf)、[`scripts/deploy-plip-plugins.sh`](../../scripts/deploy-plip-plugins.sh)。

---

## 七、版本升级与卸载语义

1. **原子替换升级**：更新已有插件时，宿主先在临时目录解压校验，再原子替换目标目录并即时清理旧版目录，不保留旧版备份或回滚；
2. **版本递增**：每次发布改动务必递增 `manifest.json` 的 `version`（SemVer）并保持 `id` 不变；
3. **卸载语义**：
   - 卸载会删除插件目录并清除该插件的普通 KV 存储（`host.storage`）；
   - 是否同时清空插件托管的加密凭据与密钥，由用户在卸载确认框中勾选 `clearAuth` 控制；
   - 通过插件导入书架的电子书、音视频、字幕与合集归宿主所有，卸载插件不会删除用户已导入的书库内容。
