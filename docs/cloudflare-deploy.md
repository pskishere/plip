# Plip Cloudflare Workers 免费海外部署指南（含国内访问加速）

本方案将 Plip 官网、Web Reader（`/app/`）、官方插件源（`/plugins/`）、版本更新、Apple 登录、多端设备同步总线与网页版 API 代理完整运行在 **Cloudflare Workers Free Tier（无需信用卡、永不休眠）** 上，且**不破坏原有 `tx` VPS 部署**，可先在测试子域灰度验证后再切 DNS。

---

## 架构与免费额度

- **Static Assets（免费不限流量 / 0 CPU）**：直接从边缘下发 `/app/*`（Web Reader）、`/plugins/*`（插件源与文档）、官网 WebP 与 CSS。
- **Worker 动态路由（10 万次/天）**：官网多语言 SSR、SEO、`/admin`、`/api/releases/*`、`/api/updates/*`、`/api/apple/*`、`/app/api/*`。
- **D1 数据库（5 GB / 500 万读/天 / 10 万写/天）**：存放 `releases`、`identities`、`oauth_attempts`、`model_accounts`、`model_pending_signins`。
- **Durable Objects（SQLite 免费层：10 万请求/天 / 13,000 GB-s/天 / 5 GB）**：设备同步总线（`DeviceChannelDO`），新版客户端收到 `/api/device-events/stream` 的 `plip-upgrade` 提示后自动切换为 `/api/device-events/ws` **WebSocket 休眠连接（空闲 0 GB-s）**，旧客户端继续平滑兼容 SSE。

---

## 一、一次性初始化（约 5 分钟）

### 1. 登录 Cloudflare
> 提示：本仓库使用 pnpm v12，首次用 `pnpm dlx` 拉起 `wrangler` 时加上 `--allow-build=esbuild --allow-build=workerd` 即可免交互放行构建脚本（或全局安装 `pnpm add -g wrangler` 后直接运行 `wrangler`）。

```bash
pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler login
```

### 2. D1 数据库与表结构（已自动创建并迁移完成）
- 已在亚太区（`APAC`）为你创建 D1 数据库 `plip-control-db`（`0ff4aee4-ed6a-4d28-8709-61cb483c578c`），并写入 [`cloudflare/wrangler.jsonc`](../cloudflare/wrangler.jsonc)，且 5 张初始业务表已建表完成。
- 后续如果新增了迁移文件，再执行：
```bash
pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler d1 migrations apply plip-control-db --remote --config cloudflare/wrangler.jsonc
```

### 3. 配置 Secrets（必填前两项，Apple 登录按需填写）
```bash
# 管理后台密码（至少 24 位随机字符串）
pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler secret put PLIP_ADMIN_PASSWORD --config cloudflare/wrangler.jsonc

# 账号匿名化 HMAC 密钥（至少 32 位，若从旧 tx 迁移请保持与旧 PLIP_IDENTITY_KEY 一致！）
pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler secret put PLIP_IDENTITY_KEY --config cloudflare/wrangler.jsonc

# 可选：Sign in with Apple（与旧服务器配置一致）
pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler secret put APPLE_CLIENT_ID --config cloudflare/wrangler.jsonc
pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler secret put APPLE_TEAM_ID --config cloudflare/wrangler.jsonc
pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler secret put APPLE_KEY_ID --config cloudflare/wrangler.jsonc
pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler secret put APPLE_PRIVATE_KEY --config cloudflare/wrangler.jsonc < /path/to/AuthKey.p8
```

若使用魔搭 ModelScope 离线模型镜像，在 `cloudflare/wrangler.jsonc` 的 `vars` 中设置 `PLIP_MODELSCOPE_MIRROR_REPO`（例如 `"yourname/plip-offline-models"`）。

---

## 二、打包、部署与日常双端同步

> 与旧 `tx` 服务器一起更新的完整全平台发版流程见 [`docs/release-process.md`](./release-process.md)（步骤四与步骤六）。

- **独立一键全量发布 Cloudflare**：
  ```bash
  pnpm cf:deploy
  ```
  等价于依次执行：`pnpm build` → `pnpm plugins:build` → `pnpm cf:assets` → `pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler deploy --config cloudflare/wrangler.jsonc`。

- **紧跟 `tx` 部署后增量同步 Cloudflare**（复用刚生成的 `dist/` 与 `packages/plugins/`）：
  ```bash
  pnpm cf:assets && pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler deploy --config cloudflare/wrangler.jsonc
  ```

- **同步最新 `release.json` 到 Cloudflare D1**（自动去除对 `tx` `/downloads/` 磁盘的依赖）：
  ```bash
  node cloudflare/scripts/sync-release.mjs --from-url https://plip.ycheung.cn/api/releases/latest
  ```

---

## 三、绑定域名与国内访问方案（二选一）

> ⚠️ Cloudflare 默认的 `*.workers.dev` 在中国大陆通常不可直连，**务必绑定自己的自定义域名**。

### 路线 A：腾讯云 EdgeOne 免费版前置（最省事 + 国内最快，前提是 `ycheung.cn` 保留国内 ICP 备案）
> 无需把 `ycheung.cn` 的 DNS 迁移到 Cloudflare，继续留在腾讯云 DNSPod 即可。

1. 保持 [`cloudflare/wrangler.jsonc`](../cloudflare/wrangler.jsonc) 中的 `PLIP_ORIGIN="https://plip.ycheung.cn"` 与 `PLIP_ALLOWED_HOSTS="plip-control.pskishere.workers.dev"`；
2. 在腾讯云 **EdgeOne 免费版（中国内地+全球）** 控制台添加站点 `ycheung.cn`（选 CNAME 接入即可，无需改 NS），再添加加速域名 `plip.ycheung.cn`：
   - **源站类型**：源站域名
   - **源站地址**：`plip-control.pskishere.workers.dev`
   - **回源协议**：仅 HTTPS（端口 `443`）
   - **回源 HOST（必填！）**：自定义 → `plip-control.pskishere.workers.dev`（不要用默认的 `plip.ycheung.cn`，否则 Cloudflare 边缘会拒收未知 Host）
   - **回源 SNI（必填！）**：自定义 → `plip-control.pskishere.workers.dev`
3. 在 **域名管理 → SSL/TLS** 申请并开启免费 HTTPS 证书，打开 **强制 HTTPS 跳转**；在 **网络优化** 中打开 **WebSocket**；
4. 在 **规则引擎** 配置以下缓存规则（从上到下生效）：
   - **规则 1（动态接口与入口不缓存）**：路径前缀为 `/api/`、`/app/api/`、`/admin`、`/downloads/`，或路径等于 `/`、`/app`、`/app/`、`/app/index.html`、`/app/sw.js` → **节点缓存：不缓存**（防止多语言首页串缓存与 PWA 更新滞后）；
   - **规则 2（插件源短缓存）**：路径等于 `/plugins/registry.json` → 缓存 `60s`；路径匹配 `/plugins/*.plipx` → 缓存 `300s`；
   - **规则 3（前端静态资产强缓存）**：路径前缀为 `/app/assets/`、`/app/translation-engine/`，或文件后缀为 `webp` / `css` / `png` / `wasm` / `bcmap` → **遵循源站**（或缓存 30 天，国内边缘节点直出，0 源站流量）；
5. 按 EdgeOne 引导在 DNSPod 将 `plip` 的解析记录从旧 `tx` IP 改为 EdgeOne 分配的 CNAME（切换前可先在 EdgeOne 控制台完成域名归属 TXT 验证）。

### 路线 B：纯 Cloudflare 自定义域名（免备案）
1. 先把 `ycheung.cn` 的域名解析（NS）接入 Cloudflare DNS（目前账户内尚未添加 Zone）；
2. 在 Cloudflare Dashboard → **Workers & Pages → `plip-control` → Settings → Domains & Routes → Add → Custom Domain**，绑定 `plip.ycheung.cn`（或先绑测试子域 `cf-test.ycheung.cn` 灰度验证）。

---

## 四、上线前实测清单

部署到测试子域后，依次验证：

```bash
# 1. 健康检查
curl -fsS https://cf-test.ycheung.cn/healthz

# 2. 验证 Edge TTS 是否被微软风控拦截（返回 ok: true 表示 Cloudflare 出口可用；若 upstreamStatus 为 403 则需评估替代方案）
curl -u "plip-admin:<你的管理员密码>" https://cf-test.ycheung.cn/admin/healthz/edge-tts

# 3. 验证设备总线零成本 WebSocket 升级提示
curl -fsS "https://cf-test.ycheung.cn/api/device-events/stream?channel=$(printf 'a%.0s' {1..64})&device=test_cli1&accept=ws"
```

并在浏览器打开 `https://cf-test.ycheung.cn/admin` 发布一次版本清单，确认首页下载卡片、`/app/` Web Reader 与 `/plugins/` 插件市场在**手机 4G/5G（不挂代理）**下可正常访问。

---

## 五、已知平台边界（与原 VPS 的差异）

1. **网页版 WebDAV CORS 代理上限**：原生桌面/移动端依然 100% 直连用户 WebDAV 不受影响；仅网页版因目标 WebDAV 无 CORS 头触发 `/app/api/webdav` 转发时，单文件请求体上限为 Cloudflare 免费版硬顶 **100 MB**（原 VPS 为 132 MB），且不支持缺中间证书的 AIA 自动补链。
2. **网页版 Edge TTS**：如果 `/admin/healthz/edge-tts` 在所在边缘区域返回微软 `403`，网页版仍可使用浏览器语音或客户端离线语音，后续也可切换官方 Azure Speech 免费层（50 万字/月）。
3. **Claude Linked Billing**：本 Worker 暂未迁入 `/api/claude-linked/*`（返回 503）；常规 OAuth 模型中转（`/app/api/model/{chatgpt,claude,kimi,qwen,mistral,minimax}/*`）已完整支持并迁入 D1。
