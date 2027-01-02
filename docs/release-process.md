# Plip 全平台发布与更新流程（Release Runbook）

本文档记录 Plip 从代码校验、CI 打包、服务端/插件源部署、iOS TestFlight 分发到 `plip.ycheung.cn` 国内镜像同步与全链路验收的完整标准操作流程。

相关文档：
- 控制服务与更新接口说明：[docs/plip-control.md](./plip-control.md)
- 国内镜像与按网络自动切源说明：[docs/domestic-mirror.md](./domestic-mirror.md)
- Cloudflare Workers 双端海外部署与域名接入说明：[docs/cloudflare-deploy.md](./cloudflare-deploy.md)

---

## 0. 统一构建号规则与发布全景

Plip 所有平台共享同一个单调递增的整数构建号 `N`（单一事实来源由 [scripts/sync-build-number.mjs](../scripts/sync-build-number.mjs) 维护）：

| 平台 / 渠道 | 版本与构建号格式 | 同步文件 / 产物 |
| --- | --- | --- |
| macOS（GitHub / 自动更新） | `<VER>+build.<N>` | `src-tauri/tauri.conf.json`、`src-tauri/tauri.app-store.conf.json`、`Plip-<VER>-mac-arm64.dmg`、`.app.tar.gz(.sig)` |
| Windows（GitHub / 自动更新） | `<VER>+build.<N>` | `Plip-<VER>-windows-x64-setup.exe(.sig)` |
| Android（GitHub / 镜像 / 应用内更新） | `versionCode = 1_000_000 + N` | `src-tauri/tauri.android.conf.json`、`Plip-<VER>-android-arm64.apk` |
| Android 墨水屏精简版（GitHub / 镜像 / 应用内更新） | `versionCode = 1_000_000 + N` | `src-tauri/tauri.android.eink.conf.json`、`Plip-<VER>-android-eink.apk` |
| iOS（TestFlight / App Store） | `<VER> (<N>)` | `src-tauri/gen/apple/plip_iOS/Info.plist`、`Plip.ipa` |
| 官方内置插件（`plip.ai`、`plip.notes`） | `<major>.<minor>.<N>`（如 `1.0.170`） | `src/plugins/*/source-package/manifest.json`、`src/lib/native/featurePluginRuntime.ts`、`packages/plugins/*.plipx` |
| Web / 控制服务 / 插件源 | 随主干双端同步部署 | `https://plip.ycheung.cn`（`tx` 服务器）与 `https://plip-control.pskishere.workers.dev`（Cloudflare Workers + D1 `plip-control-db`，后续绑定独立品牌域名后同处同步） |

### 发布顺序总览

```text
1. 发布前检查（改动范围 / 插件版本一致性 / ASC 构建号未占用）
   ↓
2. 统一递增构建号 (pnpm build:bump) + 全量本地校验 (TS / Node / Rust / iOS)
   ↓
3. git commit & git push origin main
   ↓ (单独一步，勿与 push 同批触发)
   触发 Release Plip (workflow_dispatch) + 立即取消 push 触发的云端 TestFlight
   ↓
4. 顺序部署双端（tx + Cloudflare）：插件源 (如有变更) → Web / 控制服务到 tx → 同步部署 Cloudflare Workers (Static Assets + Worker) → Nginx (如有变更)
   ↓ (必须等 Web / 插件源构建部署完成后再编译 iOS，避免 dist/ 与 default-plugins/ 竞态)
5. 本机编译、签名导出、直连上传 iOS IPA → ASC 校验 VALID → 仅分发至 Public Beta（不触碰 Internal）
   ↓
6. 等 Release Plip 全部成功 → 下载并校验 4 个安装包、2 个 .sig 与 plip.json → 原子同步到 tx、清理服务器空间并更新 release.json → 同步发布清单到 Cloudflare D1
   ↓
7. 双端（tx + Cloudflare）全链路线上验收 + 清理本机临时归档与目录
```

---

## 1. 前置环境要求

- **GitHub 凭据**：本机 `git credential`（或环境变量 `GH_TOKEN`）具备对仓库 `actions:write` 与 `contents:read` 权限。
- **生产服务器 SSH**：`ssh -o BatchMode=yes tx` 免密可用，且 `sudo -n` 具备无密码权限。
- **Cloudflare Wrangler**：本机已完成 `wrangler login`（验证命令：`pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler whoami`），可操作 `plip-control` Worker 与亚太区 D1 `plip-control-db`。
- **App Store Connect Admin API Key**（本地签名与 TestFlight 上传/分发使用）：
  - `APPLE_API_KEY_PATH`：本机 `.p8` 私钥路径（如 `~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8`）
  - `APPLE_API_KEY`：Key ID（需具备云签名与 TestFlight 管理权限的 Admin 密钥）
  - `APPLE_API_ISSUER`：Issuer UUID
  - `APPLE_TEAM_ID`：Apple Developer Team ID
  - `APPLE_APP_ID`：App Store Connect App ID（`com.pskishere.plip`）
  - `TF_INTERNAL_GROUP_ID` / `TF_PUBLIC_GROUP_ID`：`Plip Internal` 与 `Plip Public Beta` 分组 ID
- **本机代理分流（如使用 Surge Enhanced Mode）**：
  - `object-storage.apple.com` 经部分代理节点易发生 TLS 超时，建议在 Surge `[Rule]` 中（`Apple` 规则集之前）添加直连规则：
    ```ini
    # Apple App Store Connect Object Storage
    DOMAIN-SUFFIX,object-storage.apple.com,DIRECT
    ```
  - 可用 `surge-cli` 或以下命令验证连通性（返回 `HTTP/1.1 501` 且耗时 < 1s 即正常）：
    ```bash
    curl -sS -I --max-time 8 https://northamerica-1.object-storage.apple.com/
    ```

> **安全注意**：切勿在日志、终端输出、提交记录或公开文档中打印 `GH_TOKEN`、ASC 私钥内容、JWT 或签名密钥。本文档以下清单仅记录**变量名、存放位置与用途**，不包含任何真实密钥值。

### 1.1 各平台签名密钥与 GitHub Secrets / Vars 清单

| 场景 / 平台 | 变量名 / 凭据项 | 存放位置 | 用途与说明 |
| --- | --- | --- | --- |
| 桌面自动更新签名（macOS / Windows） | `TAURI_SIGNING_PRIVATE_KEY`、`TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | GitHub Secrets（本地默认 `~/.tauri/plip-updater.key`） | 由 `pnpm tauri signer sign` 为 `.app.tar.gz` 与 Windows NSIS 安装包生成 `.sig` 更新签名 |
| macOS 签名与公证 | `APPLE_CERTIFICATE`、`APPLE_CERTIFICATE_PASSWORD`、`APPLE_SIGNING_IDENTITY` | GitHub Secrets / Vars | Developer ID Application 证书（Base64 `.p12`）与签名标识，用于 `release.yml` 签名 `Plip.app` 及内嵌工具链（`yt-dlp`/`qjs`/`ffmpeg`） |
| Apple 公证 & 云端 ASC | `APPLE_API_PRIVATE_KEY`、`APPLE_API_KEY`、`APPLE_API_ISSUER`、`APPLE_TEAM_ID` | GitHub Secrets / Vars | 用于 macOS 公证提交；若启用云端 TestFlight 签名，该 Key 需具备 **Admin / 云签名**权限 |
| iOS 本地 TestFlight 上传与分发（默认） | `APPLE_API_KEY_PATH`、`APPLE_API_KEY`、`APPLE_API_ISSUER`、`APPLE_TEAM_ID`、`APPLE_APP_ID`、`TF_INTERNAL_GROUP_ID`、`TF_PUBLIC_GROUP_ID` | 仅存于发布机本地（如 `~/.appstoreconnect/private_keys/AuthKey_<KEY_ID>.p8`） | `xcodebuild -exportArchive` 自动签名导出 IPA、`xcrun altool` 直连上传，以及 ASC API 更新文案、分发双分组与提交公测审核 |
| iOS 云端 TestFlight 证书（可选） | `APPLE_DISTRIBUTION_P12`、`APPLE_DISTRIBUTION_P12_PASSWORD`、`PLIP_APPLE_USE_AUTH_KEY`、`PLIP_TESTFLIGHT_APP_STORE` | GitHub Secrets / Vars | 当 `APPLE_API_KEY` 不具备云签名权限时，可提供 Distribution `.p12` 证书供 `.github/workflows/testflight.yml` 签名 |
| Android APK 签名 | `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS` | GitHub Secrets / Vars | `release.yml` 中 `apksigner` 签名正式版 APK（Base64 PKCS#12 密钥库）；更换签名会导致旧版无法覆盖安装 |
| 插件源 Ed25519 签名（官方） | `PLIP_PLUGIN_SIGNING_KEY`、`PLIP_PLUGIN_SIGNING_KEY_ID`、`PLIP_OFFICIAL_PLUGIN_SIGNING_KEY_ID`、`PLIP_OFFICIAL_PLUGIN_SIGNING_PUBKEY` | GitHub Secrets / Vars（本地默认 `~/.tauri/plip-plugin-signing.{pem,key-id,pub}`） | `plugins.yml` 与 `scripts/deploy-plip-plugins.sh` 为 `registry.json` 写入 Ed25519 签名；客户端通过内置及编译期固定公钥验签官方 `feature` 插件并支持免发版热更新 |
| GitHub API / Release 上传 | `GH_TOKEN` / `GITHUB_TOKEN` | 本机 `git credential` / GitHub Actions 内置 | 触发 `workflow_dispatch`、取消/重试任务、读取 Release 资产元数据与上传发布产物 |
| 打包期 OAuth / 客户端构建变量 | `PLIP_APPLE_AUTH_ORIGIN`、`PLIP_GEMINI_PROJECT`、`VITE_PLIP_APPLE_AUTH_ORIGIN`（Vars） | GitHub Secrets / Vars | 注入桌面端/移动端/Web 端构建配置；服务端 `tx` 侧 OAuth 与计费私钥配置见 [docs/plip-control.md](./plip-control.md) |
| Cloudflare Workers 线上凭据 | `PLIP_ADMIN_PASSWORD`、`PLIP_IDENTITY_KEY`、`APPLE_CLIENT_ID`、`APPLE_TEAM_ID`、`APPLE_KEY_ID`、`APPLE_PRIVATE_KEY` | Cloudflare Worker Secrets（`plip-control`） | 与 `tx` 保持一致，避免切换或双端访问时管理员密码与 Apple 账号匿名 ID 不一致；详见 [docs/cloudflare-deploy.md](./cloudflare-deploy.md) |

---

## 2. 步骤一：发布前检查

### 2.1 检查改动范围

```bash
git status --short
git diff --stat
node scripts/sync-build-number.mjs --print
git status --porcelain -- src/plugins server server/deploy/plip.ycheung.cn.conf scripts
```

重点关注：
- `src/plugins/**` 或 `scripts/publish-plugins.mjs` 是否有改动（决定是否需要发布插件源）
- `server/deploy/plip.ycheung.cn.conf` 是否有改动（决定是否需要同步更新 `tx` 的 Nginx 配置）

### 2.2 内置插件版本一致性检查（强约束）

**只要 `src/plugins/<name>/` 下有任何源码变动**，以下三处版本号必须同步递增且完全一致，否则既有客户端更新后会触发 `plugin_integrity_mismatch`（且 `scripts/build-feature-plugins.mjs` 的漂移守卫也会拦截）：

1. `src/plugins/<name>/source-package/manifest.json` 中的 `version`
2. `src/lib/native/featurePluginRuntime.ts` 中的 `FALLBACK_DEFAULT_FEATURE_PLUGIN_VERSIONS`
3. `src/lib/native/featurePluginRuntime.test.mjs` 中的对应断言

快速核对命令：

```bash
for m in src/plugins/*/source-package/manifest.json; do
  node -e 'const j=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); console.log(process.argv[1], j.id, j.version);' "$m"
done
grep -n -A 6 "FALLBACK_DEFAULT_FEATURE_PLUGIN_VERSIONS" src/lib/native/featurePluginRuntime.ts
```

### 2.3 App Store Connect 构建号防撞检查

App Store Connect 一旦某个 `CFBundleVersion` 进入 `COMPLETE` / `VALID`，即**永久锁定不可复用**。在递增构建号前，先核对 ASC 的 `/v1/builds` 与 `/v1/apps/$APPLE_APP_ID/buildUploads`，确保目标构建号 `N` 尚未被占用（全平台始终保持同一个 `N`，不要只单独递增 iOS）。

---

## 3. 步骤二：递增统一构建号与全量校验

```bash
pnpm build:bump
node scripts/sync-build-number.mjs --print

pnpm typecheck
pnpm test
cargo test --manifest-path src-tauri/Cargo.toml --lib
cargo check --manifest-path src-tauri/Cargo.toml --target aarch64-apple-ios --lib
```

全部命令必须退出码为 `0` 且无失败用例后再提交。

---

## 4. 步骤三：提交、推送并触发 GitHub Actions

### 4.1 提交并推送主干

```bash
git add -A
git commit -m "feat(...): <变更摘要>; bump unified build <N>"
git push origin main
SHA=$(git rev-parse HEAD)
```

### 4.2 单独一步触发 `Release Plip` 并取消云端 TestFlight

> **重要**：必须等 `git push origin main` 完成后再发起 `workflow_dispatch`，否则可能产生永久 `queued` 且 0 个 job 的僵尸运行。

```bash
GH_TOKEN=$(printf "protocol=https\nhost=github.com\n\n" | git credential fill | awk -F= '$1=="password"{print $2}')

# 1. 手动派发 Release Plip
curl -fsS --http1.1 --retry 5 --retry-delay 2 --retry-all-errors \
  -X POST \
  -H "Authorization: Bearer $GH_TOKEN" \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "https://api.github.com/repos/pskishere/plip/actions/workflows/release.yml/dispatches" \
  -d '{"ref":"main"}'

# 2. 立即取消 push 自动触发的 Upload Plip to TestFlight（避免占用 macos-15 runner）
#    同时稍后检查 Release Plip 的 jobs total_count >= 3（windows / android / macos）
```

> **提示**：GitHub 托管的 `macos-15` runner 高峰期常在排队 15 分钟后自动取消（`0 steps`）。遇到此情况时不要重新派发整条流水线，而是调用：
> ```bash
> POST https://api.github.com/repos/pskishere/plip/actions/runs/<RUN_ID>/rerun-failed-jobs
> ```
> 该接口会保留已成功的 `windows` 与 `android` 产物，仅重试 `macos` 与 `publish`。

---

## 5. 步骤四：顺序部署插件源与 Web / 控制服务（`tx` + Cloudflare 双端同步）

> **顺序要求**：本步骤必须在本地 iOS 编译之前串行执行，避免 `dist/` 与 `default-plugins/` 并发写冲突；每次更新 `tx` 时必须同步推送 Cloudflare Workers，确保两端版本与静态资源完全一致。

1. **部署插件源到 `tx`**（当 `src/plugins/**` 或 `scripts/publish-plugins.mjs` 有改动时执行）：
   ```bash
   bash scripts/deploy-plip-plugins.sh
   ```
   同时确认 GitHub Actions `Publish Plugin Source`（`.github/workflows/plugins.yml`）运行结果为 `success`。

2. **部署 Web 与控制服务到 `tx`**：
   ```bash
   bash scripts/deploy-plip-web.sh
   ```
   脚本会自动跑测试、构建 `dist/`、校验所有 `server/*.mjs` 语法、原子切换 `/var/www/plip-reader/current`、重启 `plip-control` 并验证 `/` 与 `/app/`（出错自动回滚），同时自动执行 **`tx` 空间清理**（保留当前与上一个共 2 个发布目录、清理 `/tmp` 中超过 60 分钟的 Plip 临时目录/文件、清理未被引用的旧版 `Plip-*` 安装包与超期 `.plipx` / `*.tmp`、将 `journalctl` 日志限制在 100M 以内并打印 `du -sh` 与 `df -h`）。

3. **同步部署到 Cloudflare Workers（复用刚构建好的 `dist/` 与 `packages/plugins/`）**：
   ```bash
   pnpm cf:assets && pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler deploy --config cloudflare/wrangler.jsonc
   ```
   - 若本次仅更新前端/插件/Worker 且跳过 `tx`，也可直接运行一键命令 `pnpm cf:deploy`（自动执行 `pnpm build` + `pnpm plugins:build` + `pnpm cf:assets` + `wrangler deploy`）。
   - 若新增了 D1 表结构迁移（`cloudflare/migrations/*.sql`），需先执行：
     ```bash
     pnpm dlx --allow-build=esbuild --allow-build=workerd wrangler d1 migrations apply plip-control-db --remote --config cloudflare/wrangler.jsonc
     ```
   - 若 `tx` 侧轮换了管理员密码或 Apple 登录私钥，同步通过 `wrangler secret put` 更新到 `plip-control`。

4. **同步 Nginx 配置**（仅当 `server/deploy/plip.ycheung.cn.conf` 有变更时）：
   将新配置安装到 `tx:/etc/nginx/sites-available/plip.ycheung.cn`，在 `tx` 上执行 `sudo -n nginx -t && sudo -n systemctl reload nginx`。

---

## 6. 步骤五：本地 iOS TestFlight 构建、上传与双分组分发

### 6.1 归档、写入版本号、签名导出并上传

```bash
set -euo pipefail
BUILD_NUM=$(node scripts/sync-build-number.mjs --print)
ARCHIVE="$PWD/src-tauri/gen/apple/build/plip_iOS.xcarchive"
TMPDIR_WORK=$(mktemp -d "/tmp/plip-ios-${BUILD_NUM}.XXXXXX")
trap 'rm -rf "$TMPDIR_WORK" "$ARCHIVE"' EXIT

# 1. 准备 iOS 离线语音运行时
bash scripts/prepare-ios-zipvoice.sh

# 2. 构建无签名归档
pnpm tauri ios build --ci --target aarch64 --no-sign --archive-only \
  --config "{\"bundle\":{\"iOS\":{\"bundleVersion\":\"${BUILD_NUM}\"}}}"

# 3. 双 plist 补齐 CFBundleVersion（归档与内部 Plip.app 必须完全一致）
APP_BUNDLE=$(find "$ARCHIVE/Products/Applications" -maxdepth 1 -name '*.app' | head -n 1)
/usr/libexec/PlistBuddy -c "Set :ApplicationProperties:CFBundleVersion ${BUILD_NUM}" "$ARCHIVE/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion ${BUILD_NUM}" "$APP_BUNDLE/Info.plist"

# 4. 生成 ExportOptions.plist（使用 destination=export，由 altool 独立上传）
cat > "$TMPDIR_WORK/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>destination</key><string>export</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
  <key>method</key><string>app-store-connect</string>
  <key>signingStyle</key><string>automatic</string>
  <key>teamID</key><string>${APPLE_TEAM_ID}</string>
  <key>uploadSymbols</key><true/>
</dict>
</plist>
PLIST

# 5. 使用本机 ASC Admin Key 自动签名导出 IPA
xcodebuild -exportArchive \
  -archivePath "$ARCHIVE" \
  -exportPath "$TMPDIR_WORK/export" \
  -exportOptionsPlist "$TMPDIR_WORK/ExportOptions.plist" \
  -allowProvisioningUpdates \
  -authenticationKeyPath "$APPLE_API_KEY_PATH" \
  -authenticationKeyID "$APPLE_API_KEY" \
  -authenticationKeyIssuerID "$APPLE_API_ISSUER"

IPA_PATH=$(find "$TMPDIR_WORK/export" -maxdepth 2 -name '*.ipa' | head -n 1)

# 6. 通过 xcrun altool 上传至 App Store Connect
xcrun altool --upload-app \
  --type ios \
  -f "$IPA_PATH" \
  --apiKey "$APPLE_API_KEY" \
  --apiIssuer "$APPLE_API_ISSUER"
```

### 6.2 ASC 处理完成后分发至双分组

等待 `GET /v1/builds?filter[app]=$APPLE_APP_ID&filter[version]=<N>` 返回构建且 `processingState == "VALID"`（通常 5–12 分钟），随后通过 App Store Connect API 顺序完成：

1. **合规声明**：若 `usesNonExemptEncryption` 为 `null`，`PATCH /v1/builds/<buildId>` 设置为 `false`。
2. **中英文更新说明**：创建或更新 `zh-Hans` 与 `en-US` 的 `betaBuildLocalizations`（`whatsNew`）。
3. **加入两个测试分组**（缺一不可）：
   - `POST /v1/betaGroups/$TF_INTERNAL_GROUP_ID/relationships/builds`（**Plip Internal**）
   - `POST /v1/betaGroups/$TF_PUBLIC_GROUP_ID/relationships/builds`（**Plip Public Beta**）
4. **提交公测审核**：`POST /v1/betaAppReviewSubmissions`。
5. **状态验收**：查询 `GET /v1/builds/<buildId>/buildBetaDetail` 与 `betaAppReviewSubmission`，确认：
   - `internalBuildState == "IN_BETA_TESTING"`
   - `externalBuildState == "IN_BETA_TESTING"`
   - `betaReviewState == "APPROVED"`（或同大版本免人工复审自动通过）

---

## 7. 步骤六：镜像 GitHub Release 安装包到 `tx` 并更新 `release.json`

待 GitHub Actions `Release Plip` 的 `windows`、`android`、`macos`、`publish` 全部 `success` 后执行：

### 7.1 下载与校验产物

1. 请求 `GET https://api.github.com/repos/pskishere/plip/releases/tags/v<VER>` 获取各资产的精确 `size`、`digest (sha256)` 与 `browser_download_url`。
2. 在临时目录（`mktemp -d`，退出通过 `trap EXIT` 清理）中**顺序下载**以下 5 个文件，必须加 `--http1.1 --retry 5 --retry-delay 2 --retry-all-errors` 并配合逐文件重试校验 `size` + `sha256`（防止 GitHub CDN 偶发 `curl: (18)/(35)` 截断）：
   - `Plip-<VER>-mac-arm64.dmg`
   - `Plip-<VER>-windows-x64-setup.exe`
   - `Plip-<VER>-android-arm64.apk`
   - `Plip-<VER>-mac-arm64.app.tar.gz.sig`
   - `Plip-<VER>-windows-x64-setup.exe.sig`
3. Base64 解码两个 `.sig` 文件，断言 `trusted comment` 包含 `version:<VER>+build.<N>`。

### 7.2 原子同步安装包到 `tx`

将 3 个安装包上传至 `tx` 临时目录后，逐一原子安装至 `/var/www/plip-downloads/`：

```bash
for f in Plip-<VER>-mac-arm64.dmg Plip-<VER>-windows-x64-setup.exe Plip-<VER>-android-arm64.apk; do
  sudo -n install -o root -g root -m 0644 "/tmp/plip-stage/$f" "/var/www/plip-downloads/${f}.tmp"
  sudo -n mv -f "/var/www/plip-downloads/${f}.tmp" "/var/www/plip-downloads/$f"
done
sudo -n rm -rf -- /tmp/plip-stage
sha256sum /var/www/plip-downloads/Plip-<VER>-*
```

确认远端 `sha256sum` 与本地及 GitHub Release API 摘要完全一致。待下方 7.3 更新并切换 `release.json` 后，若跨版本号升级（例如 `1.0.2 → 1.0.3`），立即清理 `/var/www/plip-downloads/` 中不再被引用的旧版本安装包并确认 `df -h /`：

```bash
sudo -n find /var/www/plip-downloads -maxdepth 1 -type f -name 'Plip-*' ! -name 'Plip-<VER>-*' -delete
df -h /
```

### 7.3 按规范 Schema 原子更新 `release.json`

`tx:/var/lib/private/plip-control/release.json` 必须严格遵循 [server/plip-releases.mjs](../server/plip-releases.mjs) 读取的规范字段名（**注意是 `pub_date` 与 `build`，而不是 `pubDate` 或 `buildNumber`**），且必须**保留 `windows-x86_64` 与 `android` 的 `mirrors` 国内镜像数组**：

```json
{
  "version": "1.0.2",
  "notes": "统一全平台构建号 <N>：<简要更新说明>",
  "pub_date": "<ISO-8601 UTC 时间>",
  "downloads": {
    "macos": "https://plip.ycheung.cn/downloads/Plip-1.0.2-mac-arm64.dmg",
    "windows": "https://plip.ycheung.cn/downloads/Plip-1.0.2-windows-x64-setup.exe",
    "android": "https://plip.ycheung.cn/downloads/Plip-1.0.2-android-arm64.apk"
  },
  "platforms": {
    "darwin-aarch64": {
      "signature": "<Plip-1.0.2-mac-arm64.app.tar.gz.sig 原文>",
      "url": "https://github.com/pskishere/plip/releases/download/v1.0.2/Plip-1.0.2-mac-arm64.app.tar.gz",
      "build": 139
    },
    "windows-x86_64": {
      "signature": "<Plip-1.0.2-windows-x64-setup.exe.sig 原文>",
      "url": "https://github.com/pskishere/plip/releases/download/v1.0.2/Plip-1.0.2-windows-x64-setup.exe",
      "build": 139,
      "mirrors": [
        "https://plip.ycheung.cn/downloads/Plip-1.0.2-windows-x64-setup.exe"
      ]
    }
  },
  "android": {
    "url": "https://github.com/pskishere/plip/releases/download/v1.0.2/Plip-1.0.2-android-arm64.apk",
    "build": 1000139,
    "sha256": "<APK SHA-256>",
    "mirrors": [
      "https://plip.ycheung.cn/downloads/Plip-1.0.2-android-arm64.apk"
    ]
  }
}
```

以 `plip-control:plip-control`、`0600` 权限原子替换并重启服务：

```bash
sudo -n install -o plip-control -g plip-control -m 0600 /tmp/release.json /var/lib/private/plip-control/release.json.tmp
sudo -n mv -f /var/lib/private/plip-control/release.json.tmp /var/lib/private/plip-control/release.json
sudo -n systemctl restart plip-control
sudo -n systemctl is-active plip-control
```

### 7.4 同步更新 Cloudflare D1 `releases` 发布清单

`tx` 更新 `release.json` 后，立即把同一版本清单同步到 Cloudflare 亚太区 D1 `plip-control-db`（脚本会自动将指向 `tx` 磁盘的 `https://plip.ycheung.cn/downloads/...` 转为 GitHub Releases `v<VER>` 直链，并保留 `downloads_cn`、签名与构建号，保证 Cloudflare 端零依赖 `tx` 磁盘）：

```bash
node cloudflare/scripts/sync-release.mjs --from-url https://plip.ycheung.cn/api/releases/latest
```

（若需要提前预览转换结果，可先附加 `--dry-run`；也可通过 `--from-file /tmp/release.json` 直接从本地文件同步。）

---

## 8. 步骤七：全链路线上验收与本机清理

逐项验收全部通过后，方可宣布本次发布完成：

1. **健康检查与发布清单**：
   - `GET https://plip.ycheung.cn/healthz` → `{"status":"ok"}`（重启后可带 `--retry 5 --retry-delay 1`）
   - `GET https://plip.ycheung.cn/api/releases/latest` → 核对 `darwin-aarch64.build == N`、`windows-x86_64.build == N`、`android.build == 1_000_000 + N`、`android.sha256` 及 `mirrors` 完整
2. **桌面自动更新接口**：
   - `GET /api/updates/darwin/aarch64/<VER>` 带 `x-plip-update-build: <N-1>` → 返回 `<VER>+build.<N>`；带 `<N>` → 返回 `HTTP 204`
   - `GET /api/updates/windows/x86_64/<VER>` 带 `x-plip-update-build: <N-1>` → 返回 `<VER>+build.<N>`；带 `<N>` → 返回 `HTTP 204`
   - `GET /api/updates/windows/x86_64/<VER>?route=cn` 带 `x-plip-update-build: <N-1>` → `url` 为 `https://plip.ycheung.cn/downloads/Plip-<VER>-windows-x64-setup.exe`
3. **镜像下载文件大小**：
   - 对 3 个 `https://plip.ycheung.cn/downloads/Plip-<VER>-*` 执行 `HEAD`，确认 `HTTP 200` 且 `Content-Length` 与 GitHub Release 资产字节数一致
4. **Web / 插件源 / 模型镜像 / SEO**：
   - `/`、`/app/`、`/plugins/`、`/plugins/registry.json`、`/api/model-mirrors.json`、`/robots.txt`、`/sitemap.xml`、`/llms.txt` 全部返回 `HTTP 200`
   - 若本次包含插件更新，核对 `/plugins/registry.json` 中各插件版本号与 SHA-256 为最新值
5. **Cloudflare Workers 同步验收**（默认域名 `https://plip-control.pskishere.workers.dev`，绑定新自定义域名后同步验收该域名）：
   - `GET /healthz` → `{"status":"ok","runtime":"cloudflare-workers"}`
   - `GET /api/releases/latest` → 核对 `version == <VER>`、`darwin-aarch64.build == N`、`windows-x86_64.build == N`、`android.build == 1_000_000 + N` 且 `downloads.*` 不指向旧 `tx` 磁盘
   - `HEAD /downloads/Plip-<VER>-mac-arm64.dmg` → 返回 `HTTP 302`，`Location` 指向 GitHub Releases（或国内镜像）
   - `GET /plugins/registry.json` → 插件版本号与 `tx` 一致，且响应头仅含单一 `Access-Control-Allow-Origin: *`
   - `GET /`、`/app/`、`/api/model-mirrors.json`、`/api/auth/providers` 均返回 `HTTP 200`
6. **本机与 `tx` 残留清理**：
   - 本机：确认 `src-tauri/gen/apple/build/plip_iOS.xcarchive`、`/tmp/plip-ios-*`、`/tmp/plip-mirror-*` 均已清理完毕
   - `tx` 服务器：确认 `/tmp` 无残留 `plip-*` / `release-*.json`、`/var/www/plip-downloads/` 仅保留当前版本 3 个安装包、`/var/www/plip-reader/releases/` 仅保留最近 2 个版本，并核对 `df -h /` 磁盘可用空间充足（注意仅清理 Plip 自身目录，勿触碰同机其他业务目录）

---

## 9. 常见故障与避坑速查

| 现象 | 根因 | 处理方式 |
| --- | --- | --- |
| `xcrun altool` 连接 `northamerica-1.object-storage.apple.com` 发生 TLS 超时 | Surge Enhanced Mode Fake-IP 将 `*.apple.com` 路由至不通的代理节点 | 在 Surge `[Rule]` 的 `Apple` 规则集前添加 `DOMAIN-SUFFIX,object-storage.apple.com,DIRECT` |
| GitHub Actions `Upload Plip to TestFlight` 报 `Cloud signing permission error` | 仓库配置的 `APPLE_API_KEY` 无云签名权限且未配置 `APPLE_DISTRIBUTION_P12` | 取消 push 自动触发的云端 TestFlight，改用本机 Admin Key 签名上传（或替换为 Admin Key 秘钥） |
| `Release Plip` 的 `workflow_dispatch` 永久 `queued` 且 `0` 个 job | 与 `git push` 同一步紧邻派发触发 GitHub Actions 竞态 | 先完成 `git push`，再在单独一步派发 `release.yml` 并校验 `jobs.total_count >= 3` |
| `Release Plip` 的 `macos` 在 15 分钟后自动取消（`0 steps`） | GitHub 托管 `macos-15` runner 池高峰期排队超时 | 调用 `POST /actions/runs/<id>/rerun-failed-jobs`，保留 `windows` / `android` 仅重跑 `macos` 与 `publish` |
| `/api/updates/...` 对旧构建号误返回 `HTTP 204` | `release.json` 误写入 `buildNumber` 而未更新规范字段 `build` | 检查 `tx:/var/lib/private/plip-control/release.json` 的 `platforms.*.build`、`android.build` 与 `pub_date` |
| 客户端插件加载报 `plugin_integrity_mismatch` | `src/plugins/<name>/` 代码已改，但清单或内置 fallback 版本未同步递增 | 同步递增 `manifest.json`、`featurePluginRuntime.ts` 与对应单测，再重新部署 |
| 下载 GitHub Release 资产出现 `curl: (18)` / `(35)` 截断 | GitHub CDN HTTP/2 偶发断流 | 强制使用 `curl --http1.1 --retry 5 --retry-delay 2 --retry-all-errors` 并逐文件校验字节数与 SHA-256 |
| `zsh` 脚本报错 `command not found` 或 `read-only variable` | 在 `zsh` 中使用了保留变量名 `path` 或 `status` | 改用 `ep`、`http_code` 等普通变量名，且通配符清理前加 `setopt nullglob` |
