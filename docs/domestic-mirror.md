<a id="zh-cn"></a>

# Plip 国内下载加速与按网络自动切源指南

> **语言 / Language:** [English Overview](#en) · **简体中文**

Plip 支持在**不占用国内 VPS 磁盘与带宽**的前提下，为中国大陆与海外用户自动按当前网络环境选择最快且可达的下载线路，并对所有模型、运行库、插件与安装包执行端到端加密校验（SHA-256 / Ed25519 / APK 签名证书）。

## 1. 客户端按网络自动切源机制

在 **设置 → 下载线路** 中提供三种模式（默认 `自动（按网络优选）`）：

- **自动（按网络优选）**：下载前并发探活国内镜像与官方源（轻量 `Range: bytes=0-0` 探测，3.5s 超时，结果缓存 5 分钟并在网络恢复或失败时自动失效），谁先健康响应就用谁；下载中若断流、超时或校验失败，自动切换下一候选源并基于 HTTP `Range` **无缝断点续传**。
- **国内镜像优先**：优先走 ModelScope / `hf-mirror.com` / `plip.ycheung.cn`，失败时自动回退官方源。
- **官方直连优先**：优先走 Hugging Face / GitHub Releases / Google Storage，失败时自动回退国内镜像。

覆盖范围：
1. **混元本地翻译模型 `Hy-MT3-1.8B-Q4_K_M.gguf`（1.26 GiB）**：内置腾讯混元官方 ModelScope 仓库（SHA-256 与 Hugging Face 逐字节一致）+ `hf-mirror.com` + 官方 Hugging Face，开箱即用。
2. **`llama.cpp` / `sherpa-onnx` 运行库、ZipVoice 离线语音（轻量 & 高清）、Vocos 声码器、SenseVoice 离线语音转写**：全平台（含 macOS）强制 SHA-256 与精确字节数校验，支持从 `https://plip.ycheung.cn/api/model-mirrors.json` 热更新国内镜像地址。
3. **Bergamot 轻量离线翻译**：原生客户端与 Web 版均支持按网络自动在 ModelScope 镜像、官网代理与 Mozilla GCS 之间切换与回退。
4. **插件市场**：默认将 `plip.ycheung.cn` 官方源排在第一位，同版本插件按当前线路择优，下载失败时自动回退另一源的同 SHA-256 安装包。
5. **桌面与 Android 软件更新**：支持在发布清单中配置国内镜像 `mirrors`（可托管在 ModelScope 或自定义 CDN，不占 VPS 空间），桌面端失败自动切换线路重试，Android 端支持按网络测速、断点续传与实时百分比进度。

---

## 2. 一次性搭建免费的 ModelScope 模型镜像仓（零 VPS 磁盘占用）

在 [魔搭社区 ModelScope](https://www.modelscope.cn/) 创建一个公开模型仓库（例如 `yourname/plip-offline-models`），然后在可访问 GitHub 与 Google Storage 的开发机上运行：

```bash
node scripts/sync-modelscope-mirror.mjs \
  --repo yourname/plip-offline-models \
  --out ./.modelscope-mirror
```

该脚本会自动下载并校验以下内容（总计约 1.1 GB，全部经 SHA-256 校验）：
- `runtime/`：macOS / Windows 的 `llama.cpp` 与 `sherpa-onnx` 运行库（共 8 个包）
- `models/`：ZipVoice INT8 / FP32、Vocos 24kHz、SenseVoice INT8（共 4 个包；混元已内置腾讯官方魔搭直链，无需重复上传）
- `bergamot/`：Mozilla `db/models.json` 及常用语种（`zh,zh_hant,en,ja,ko,fr,es,de`）离线翻译包
- `model-mirrors.json`：可直接部署到服务器的动态镜像清单

上传到 ModelScope：

```bash
cd .modelscope-mirror
git init
git lfs install
git remote add origin https://www.modelscope.cn/yourname/plip-offline-models.git
git add .
git commit -m "Sync Plip offline models and Bergamot packs"
git push -u origin master
```

---

## 3. 在 `plip.ycheung.cn` 启用动态镜像清单（仅需几 KB）

方式 A（推荐，一行环境变量）：在服务器 `/etc/plip-control/service.env` 中添加：

```ini
PLIP_MODELSCOPE_MIRROR_REPO=yourname/plip-offline-models
```

重启服务后立即生效：

```bash
sudo systemctl restart plip-control
curl -fsS https://plip.ycheung.cn/api/model-mirrors.json
```

方式 B（热更新无需重启）：将生成的 `model-mirrors.json` 放到 `/var/lib/plip-control/model-mirrors.json`，`plip-control` 会根据文件修改时间自动热重载。如需额外挂载自定义 CDN 域名用于安装包分发，可在 `service.env` 中追加：

```ini
PLIP_DOWNLOAD_HOSTS=dl.plip.ycheung.cn
```

---

## 4. 发布带国内镜像的安装包与更新包（不占 VPS 空间）

可以将 `.dmg` / `.app.tar.gz` / `.apk` 同时上传到 GitHub Releases 和 ModelScope 仓库，然后生成带 `--mirror-url` 的更新元数据：

```bash
# macOS 自动更新清单
node scripts/prepare-mac-release.mjs \
  src-tauri/target/release/bundle/macos/Plip.app \
  src-tauri/target/releases/plip/mac/v1.0.3 \
  --mirror-url https://www.modelscope.cn/models/yourname/plip-releases/resolve/master/Plip-mac-aarch64.app.tar.gz

# Android 应用内更新清单
pnpm app:release:android \
  ./Plip-1.0.3-android-arm64.apk \
  https://github.com/pskishere/plip/releases/download/v1.0.3/Plip-1.0.3-android-arm64.apk \
  --mirror-url https://www.modelscope.cn/models/yourname/plip-releases/resolve/master/Plip-1.0.3-android-arm64.apk
```

官网首页下载卡片还支持在发布清单 JSON 中提供 `downloads_cn`（如 `{ "macos": "https://www.modelscope.cn/..." }`），简体中文访客默认直连国内镜像并附带 GitHub 备用入口，海外访客默认走 GitHub 并附带国内镜像入口。

---

<a id="en"></a>

## English Overview: Network-Aware Mirror Routing & Resumable Downloads

Plip automatically selects the fastest reachable download origin for both global and mainland China networks **without consuming domestic VPS storage or bandwidth**, while enforcing end-to-end cryptographic verification (SHA-256, Ed25519, and APK signing certificates) on every model, runtime, plugin archive, and installer.

### Client Download Route Modes (**Settings → Download Route**)

- **Auto (fastest reachable, default):** Concurrently probes official sources (Hugging Face, GitHub Releases, Google Storage) and China mirrors (ModelScope, `hf-mirror.com`, `plip.ycheung.cn`) using lightweight `Range: bytes=0-0` checks (3.5 s timeout, cached for 5 minutes and invalidated on failure/network change). On stall, timeout, or checksum mismatch, it fails over to the next candidate and resumes seamlessly via HTTP `Range`.
- **China Mirror Preferred:** Uses ModelScope / `hf-mirror.com` / `plip.ycheung.cn` first, falling back to official origins on error.
- **Official Direct Preferred:** Uses Hugging Face / GitHub Releases / Google Storage first, falling back to mirrors on error.

### Covered Assets

1. **Local translation model (`Hy-MT3-1.8B-Q4_K_M.gguf`, 1.26 GiB):** Built-in ModelScope + `hf-mirror.com` + official Hugging Face mirrors with identical SHA-256 digests.
2. **Native runtimes & speech models (`llama.cpp`, `sherpa-onnx`, ZipVoice, Vocos, SenseVoice):** Verified by exact byte length and SHA-256, with dynamic mirror discovery via `/api/model-mirrors.json`.
3. **Bergamot lightweight offline translation:** Automatic failover across ModelScope, server proxy, and Mozilla GCS on both native apps and Web.
4. **Desktop & Android installers / updates:** Release manifests support optional `mirrors` and `downloads_cn` entries hosted on ModelScope or custom CDNs, with automatic failover and resumable progress reporting.

### Self-Hosting a Zero-VPS ModelScope Mirror

1. Create a public ModelScope model repo (e.g., `<yourname>/plip-offline-models`) and run `node scripts/sync-modelscope-mirror.mjs --repo <yourname>/plip-offline-models --out ./.modelscope-mirror`, then push with Git LFS.
2. Enable dynamic mirror resolution in `plip-control` by setting `PLIP_MODELSCOPE_MIRROR_REPO=<yourname>/plip-offline-models` (or placing `model-mirrors.json` in `STATE_DIRECTORY`).
3. Pass `--mirror-url <url>` to `scripts/prepare-mac-release.mjs` or `pnpm app:release:android` when generating update manifests.
