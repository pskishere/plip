<p align="center"><img src="public/plip-logo-192.png" width="80" alt="Plip"></p>

<h1 align="center">Plip</h1>

<p align="center"><strong>本地优先的电子书、PDF、漫画与影音阅读器。</strong></p>

<p align="center">
  <a href="https://plip.ycheung.cn/">官网下载</a> ·
  <a href="https://plip.ycheung.cn/app/">网页版阅读器</a> ·
  <a href="https://plip.ycheung.cn/plugins/">插件目录</a> ·
  <a href="docs/faq.md#zh-cn">常见问题</a> ·
  <a href="docs/plugin-development/README.md">插件开发文档</a> ·
  <a href="https://testflight.apple.com/join/ZxvZvK7W">iOS 测试版</a>
</p>

<p align="center"><a href="README.md">English</a> · <strong>简体中文</strong></p>

<p align="center"><img src="server/plip-library.webp" width="900" alt="Plip macOS 书架界面"></p>

## 核心功能

- **格式与书库。** 支持导入 EPUB、PDF、MOBI/AZW3、FB2、DjVu、TXT、Markdown、DOCX/RTF/ODT、CBZ/CBR 漫画、本地音视频与网页文章（客户端支持干净阅读视图与原网页模式切换）。支持书架分组与全文检索，客户端另提供 Wi-Fi 传书与私密书架。书库默认本地优先存储在你的设备上。
- **排版、PDF 与漫画。** 支持单页、双页与滚动阅读自由切换，内置纸张纹理、悬浮画布/经典分栏空间布局、自适应背景柔光、自定义字体、iOS 120Hz ProMotion 顺滑手势与简繁转换。PDF 支持原版切边、重排与扫描件 OCR（macOS/iOS 支持离线 Apple Vision OCR，全平台支持 AI 视觉模型 OCR），漫画支持日漫右翻与条漫模式。
- **翻译与语言精读。** 覆盖 10 种目标语言（含古文译白话），支持行间或双语对照翻译，可选轻量离线引擎（Bergamot）、客户端本地大模型（`llama.cpp`）、桌面端加密实时翻译卸载或 AI 模型，并可导出整书双语 EPUB。精读内置离线拼音与英语自然拼读拆解、自带与 MDict 词典查词、词汇标注、语法解析与生词本间隔复习。
- **笔记、听书与影音。** 支持多色划线与想法卡片集中管理、全文筛选、一键直达原文与 Markdown 导出。支持在线神经语音或客户端离线本地 TTS（含 ZipVoice 音色克隆与离线听书包导出，支持高亮同步跟随与边听边译）。音视频支持交互字幕、画中画、A–B 复读与桌面端本地语音转写。
- **AI 问书、知识 Wiki 与阅读记忆。** 支持单书伴读、按需跨书库问答与免配置联网问答，附带可验证原著引用（`[1]`）、联网来源引用（`[W1]`）、交互提问与操作确认卡片、对话历史检索、一键原文跳转与 Markdown / Mermaid 图表；客户端具备本地混合检索（SQLite FTS5 + 向量、相邻切片拼接与重排），内置结构化**知识 Wiki**（支持 `[[双链]]` 与 Obsidian Markdown 导出）、持久**阅读记忆**、免密钥多源搜索与网页正文提取（并支持切换模型原生联网及 Tavily / 博查 / 智谱 / Perplexity / Brave / Exa / Serper / SearXNG），且可与已启用的 `.plipx` 书源、知识源、词典与笔记导出插件联动。可自由接入主流模型 API 或本地 Ollama，私密书架默认对 AI 索引、Wiki、记忆、联网及外部插件完全隔离。
- **模块化插件、同步与按网络切源下载。** 官方内置 AI（`plip.ai`）与笔记（`plip.notes`）模块可按需开关；独立发行客户端与网页版还支持通过静态 HTTPS `registry.json` 或 `github:<owner>/<repo>` 订阅第三方沙箱化、Ed25519 签名的 `.plipx` 外部源插件（书源、媒体源、知识源、词典、笔记导出）。支持自有 WebDAV 云盘同步与局域网加速、完整本地 ZIP 整库备份，以及国内/海外按网络自动测速切源与 HTTP Range 断点续传下载离线模型与更新包。

## 概览

| 维度 | 能力说明 |
| :--- | :--- |
| **支持平台** | macOS（Apple 芯片）、Windows、Linux、iOS（[TestFlight](https://testflight.apple.com/join/ZxvZvK7W)）、Android、Android 墨水屏与 [网页版 PWA](https://plip.ycheung.cn/app/)（另配 Plip Reader Chrome 扩展）——无需注册账号 |
| **支持格式** | EPUB、PDF、MOBI/AZW3、FB2、DjVu、TXT、Markdown、HTML、DOCX/RTF/ODT、CBZ/CBR/CB7/CBT 漫画、本地音视频与网页文章 |
| **阅读、PDF 与漫画** | 单页、双页与垂直滚动切换，纸张纹理、自定义字体与简繁转换；PDF 原版切边、重排与扫描件 OCR（macOS/iOS 离线 Apple Vision OCR，全平台 AI 视觉模型 OCR）；日漫右翻与条漫模式 |
| **翻译与精读** | 10 种目标语言（含古文译白话），支持离线 Bergamot、客户端本地 `llama.cpp`、桌面端加密实时翻译卸载或在线 AI，支持双语 EPUB 导出；内置离线拼音与英语自然拼读拆解、自带与 MDict 词典、语法解析与生词本间隔复习 |
| **听书与影音** | 在线神经语音或客户端离线本地 TTS（`sherpa-onnx` / ZipVoice 音色克隆与离线听书包导出），支持高亮跟随与边听边译；音视频支持交互字幕、画中画、A–B 复读与桌面端本地语音转写（Mac App Store 构建采用 macOS 原生 `AVFoundation` 音轨解码） |
| **AI 与隐私** | 单书伴读、书库按需检索与联网搜索/网页精读（`[1]` 原著引用 + `[W1]` 联网来源引用，免密钥多源默认 + 可选模型原生联网/BYOK 搜索引擎），支持本地 FTS5 + 向量混合检索、结构化知识 Wiki（含 Obsidian Markdown 导出）、持久阅读记忆、交互提问/审批确认与 `.plipx` 书源/知识源/词典/导出插件联动；自由接入主流模型 API（OpenAI、Claude、Gemini、DeepSeek、Qwen、GLM、Kimi、MiniMax、Mistral）或本地 Ollama；私密书架对 AI 索引、Wiki、记忆、联网与外部插件完全隔离 |
| **同步、备份与插件** | 本地优先存储，可选自有 WebDAV 云盘同步与局域网加速；支持本地 ZIP 整库备份与笔记 Markdown 导出；官方模块化插件（`plip.ai`、`plip.notes`）+ 去中心化、沙箱化、Ed25519 签名的第三方 `.plipx` 外部源插件 |

## 界面一览

<table>
  <tr>
    <td width="50%" align="center">
      <img src="server/plip-reading.webp" alt="阅读界面" width="100%">
      <sub><strong>阅读</strong> · 纸张质感、自定义排版、原版 PDF 与漫画</sub>
    </td>
    <td width="50%" align="center">
      <img src="server/plip-translation.webp" alt="翻译与精读界面" width="100%">
      <sub><strong>翻译与精读</strong> · 双语对照、词汇标注与语法解析</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="server/plip-notes.webp" alt="笔记与想法界面" width="100%">
      <sub><strong>笔记与想法</strong> · 多色划线、想法卡片与 Markdown 导出</sub>
    </td>
    <td width="50%" align="center">
      <img src="server/plip-ai.webp" alt="AI 问书与知识库界面" width="100%">
      <sub><strong>AI 问书与知识库</strong> · 跨书库语义检索与原著引用跳转</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="server/plip-plugins.webp" alt="模块化插件界面" width="100%">
      <sub><strong>模块化插件</strong> · 按需开关内置模块，扩展 <code>.plipx</code> 外部源</sub>
    </td>
    <td width="50%" align="center">
      <img src="server/plip-sync.webp" alt="本地优先与多端同步界面" width="100%">
      <sub><strong>本地优先与同步</strong> · WebDAV 云盘同步、整库备份与生词复习</sub>
    </td>
  </tr>
</table>

## 快速开始

1. 在 **macOS（Apple 芯片）**、**Windows**、**Linux**、**Android** 安装客户端，加入 **iOS（TestFlight）** 测试，或直接打开 **网页版（PWA）**——无需注册账号即可使用。
   [官网下载](https://plip.ycheung.cn/) · [GitHub Releases](https://github.com/pskishere/plip/releases/latest) · [iOS 测试版](https://testflight.apple.com/join/ZxvZvK7W) · [网页版阅读器](https://plip.ycheung.cn/app/)
2. 点击 **导入**（客户端亦支持 **Wi-Fi 传书**），选择电子书、PDF、漫画压缩包或本地音视频文件即可开始阅读。
3. *（可选）* 在 **设置 → 下载线路** 中可按网络环境自动优选国内镜像（ModelScope / `hf-mirror`）或官方源，所有离线模型与更新包均执行端到端 SHA-256 校验与断点续传（详见 [国内下载加速指南](docs/domestic-mirror.md)）。

## 常见问题

- **需要注册账号吗？书籍会上传到官方云端吗？**
  不需要。书库、笔记、译文与离线模型默认仅保存在本机。开启云同步后，数据只同步至你自己的 WebDAV 云盘；客户端的「私密书架」默认与云同步、默认备份、AI 知识库检索及外部插件完全隔离。详见 [隐私政策](https://plip.ycheung.cn/privacy)。
- **支持扫描版 PDF OCR 和完全离线翻译吗？**
  支持。macOS 与 iOS 提供离线 Apple Vision OCR，全平台支持 AI 视觉模型 OCR。翻译支持轻量离线引擎（Bergamot）、客户端本地 `llama.cpp` 模型、桌面端加密卸载以及在线 AI，并可导出整书双语 EPUB。
- **AI 问书支持本地 Ollama 和自定义 API Key 吗？**
  支持。可连接本地 Ollama（对话与向量嵌入）、OpenAI 兼容接口及主流模型提供商（OpenAI、Claude、Gemini、DeepSeek、Qwen、GLM、Kimi、MiniMax、Mistral），客户端内置本地 SQLite FTS5 + 向量混合检索；不需要时也可在插件设置中关闭内置 AI 模块。
- **`.plipx` 插件体系如何运作？App Store 版本与独立发行版有何区别？**
  官方插件目录分发一方模块化组件（`plip.ai`、`plip.notes`）。在独立桌面端、Android、非商店 iOS 与网页版中，你还可以通过 `github:<owner>/<repo>` 或静态 HTTPS `registry.json` 订阅由第三方社区维护的 `.plipx` 外部源插件（书源、媒体源、词典、笔记导出），所有包均经 SHA-256 与 Ed25519 签名校验并运行于受限 Web Worker 中。App Store 渠道构建（`mode === 'app-store'`）会在编译与打包期静态移除外部插件加载代码及第三方视频下载组件，macOS 商店版改用系统原生 `AVFoundation` 进行本地音轨解码。
- **如何备份或迁移自己的数据？**
  支持导出/恢复完整的本地 ZIP 整库备份（`plip-backup-v1`，含书籍、章节、书架、批注、设置、生词本、自定义字体及可选原文件），同时支持笔记 Markdown 导出、双语 EPUB 导出与离线听书包导出。

查看更多详细解答请参阅 [完整 FAQ](docs/faq.md#zh-cn)，亦可通过 [`llms.txt`](https://plip.ycheung.cn/llms.txt) 获取面向 AI 工具的结构化项目概览。

## 文档索引

- [常见问题 FAQ（English / 简体中文）](docs/faq.md#zh-cn)
- [插件开发文档（简体中文）](docs/plugin-development/README.md) · [Plugin Development Guide (English)](docs/plugin-development/README.en.md)
- [国内下载加速与按网络自动切源指南（English / 简体中文）](docs/domestic-mirror.md)
- [控制面服务与自托管说明](docs/plip-control.md)

## 开发指南

开发环境需要 **Node.js 24**、**pnpm 12.23.0**，以及 **Rust 工具链**（用于构建 Tauri 原生客户端）。

```sh
pnpm install --frozen-lockfile
pnpm dev
```

常用命令：

- `pnpm typecheck` / `pnpm test` / `pnpm build` — 类型检查、运行测试与构建网页版。
- `pnpm app:dev` / `pnpm app:build` — 启动或打包独立发行版 Tauri 桌面客户端（[Tauri 环境准备](https://v2.tauri.app/start/prerequisites/)）。
- `pnpm app:store:mac` / `pnpm app:store:ios` — 构建 App Store 渠道安装包（编译期静态裁剪外部插件与第三方下载组件）。
- `pnpm app:ios:dev` / `pnpm app:android:dev` — 在 iOS 或 Android 模拟器/设备运行。
- `pnpm app:android:eink` — 构建面向电子墨水屏的轻量精简版 Android APK（默认开启墨水屏黑白无动效模式、兼容 64/32 位且不含重型本地模型库）。
- `pnpm build:bump` — 统一递增桌面端、iOS、Android、Android 墨水屏与官方内置插件（`plip.ai`、`plip.notes` 自动同步为 `<major>.<minor>.<build>`）构建号。
- `pnpm plugins:build` — 构建官方功能插件（`plip.ai`、`plip.notes`）并生成 `packages/plugins/` 目录。

如需开发并独立发布第三方 `.plipx` 外部源插件（书源、媒体源、词典或笔记导出），请参阅 [插件开发文档](docs/plugin-development/README.md) 或浏览 [官方插件目录](https://plip.ycheung.cn/plugins/)。

## 致谢

- 离线翻译使用了 Mozilla Public License 2.0 许可的 Bergamot Translator（[源码](https://github.com/browsermt/bergamot-translator/tree/8cc5d0495479c9ec56eafafd6bcd7fb5b929ca98) · [协议](https://mozilla.org/MPL/2.0/)），客户端本地大模型推理使用 [llama.cpp](https://github.com/ggml-org/llama.cpp)。
- 客户端离线朗读与本地语音转写使用 [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)。
