<p align="center"><img src="public/plip-logo-192.png" width="80" alt="Plip"></p>

<h1 align="center">Plip</h1>

<p align="center"><strong>A local-first reader for ebooks, PDFs, comics, and media.</strong></p>

<p align="center">
  <a href="https://plip.ycheung.cn/">Download</a> ·
  <a href="https://plip.ycheung.cn/app/">Web Reader</a> ·
  <a href="https://plip.ycheung.cn/plugins/">Plugins</a> ·
  <a href="docs/faq.md">FAQ</a> ·
  <a href="docs/plugin-development/README.en.md">Plugin Docs</a> ·
  <a href="https://testflight.apple.com/join/ZxvZvK7W">iOS Beta</a>
</p>

<p align="center"><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>

<p align="center"><img src="server/plip-library-en.webp" width="900" alt="Plip bookshelf on macOS"></p>

## Core Capabilities

- **Library & formats.** Import EPUB, PDF, MOBI/AZW3, FB2, DjVu, TXT, Markdown, DOCX/RTF/ODT, CBZ/CBR comics, local audio/video, and web articles (with clean reader view and live web mode in native apps). Organize with shelves and full-text search, plus Wi-Fi transfer and Private Shelf in native apps. Your library stays local-first on your device.
- **Typography, PDF & comics.** Switch freely between single-page, two-page spread, and continuous vertical scrolling with paper textures, customizable Floating Canvas / Split workspace layouts, adaptive ambient glow, custom fonts, 120Hz ProMotion smooth gestures on iOS, and Simplified/Traditional Chinese conversion. PDFs support original margin auto-crop, text reflow, and scanned PDF OCR (offline Apple Vision OCR on macOS/iOS; AI vision-model OCR everywhere). Comics support right-to-left (RTL) manga and vertical webtoon modes.
- **Translation & language study.** Translate side-by-side or inline across 10 target languages (including Classical-to-modern Chinese) via offline Bergamot, native local models (`llama.cpp`), encrypted desktop live-translation offload, or AI models, and export translated/bilingual EPUBs. Study inline with offline Pinyin, offline English phonics breakdowns, built-in and MDict dictionaries, word glosses, grammar breakdowns, and spaced-repetition vocabulary cards.
- **Notes, audiobooks & media.** Save color-coded highlights and thought cards, filter notes across your library, jump back to the original passage, and export Markdown. Listen with online neural voices or native offline TTS (`sherpa-onnx` / ZipVoice voice cloning and downloadable offline audiobook packs) with live highlight tracking and listen-while-translating. Study audio and video with interactive transcripts, Picture-in-Picture, A–B loops, and local desktop speech-to-text transcription.
- **AI assistant, knowledge wiki & memory.** Chat with a single book, ask across your library on demand, or run general & web-grounded Q&A with clickable book citations (`[1]`), web source citations (`[W1]`), interactive ask-user / approval checkpoints, conversation history search, and Markdown/Mermaid diagrams — backed by local hybrid search (SQLite FTS5 + vector with adjacent-chunk stitching and reranking) in native apps, a structured **Knowledge Wiki** (with `[[wikilinks]]` and Obsidian Markdown export), persistent **Reading Memory**, built-in keyless web search + webpage reading (or optional BYOK/native search providers), and automatic integration with enabled `.plipx` book/knowledge/dictionary/export plugins. Connect major AI provider APIs or local Ollama while keeping Private Shelf books strictly isolated from indexing, wiki, memory, web access, and external plugins.
- **Modular plugins, sync & network-aware downloads.** Toggle first-party AI (`plip.ai`) and Notes (`plip.notes`) modules or subscribe to third-party Ed25519-signed `.plipx` source plugins (book catalogs, media feeds, knowledge sources, dictionaries, note exporters) via static HTTPS `registry.json` feeds or `github:<owner>/<repo>`. Sync across macOS, Windows, Linux, iOS, Android, and Web (PWA) using your own WebDAV cloud storage with optional LAN peer acceleration, export full local ZIP backups, and download offline models/updates with automatic global/China mirror routing and HTTP Range resume.

## At a Glance

| Area | Details |
| :--- | :--- |
| **Platforms** | macOS (Apple Silicon), Windows, Linux, iOS ([TestFlight](https://testflight.apple.com/join/ZxvZvK7W)), Android, Android E-Ink, and [Web PWA](https://plip.ycheung.cn/app/) (plus companion Plip Reader Chrome Extension) — no account required |
| **Formats** | EPUB, PDF, MOBI/AZW3, FB2, DjVu, TXT, Markdown, HTML, DOCX/RTF/ODT, CBZ/CBR/CB7/CBT comics, local audio/video, and web articles |
| **Reading, PDF & Comics** | Single-page, two-page spread, and vertical scroll; paper textures, custom fonts, Simplified/Traditional conversion; PDF margin crop, reflow & scanned OCR (offline Apple Vision on macOS/iOS, AI vision fallback everywhere); RTL manga & webtoon modes |
| **Translation & Study** | 10 target languages (including Classical-to-modern Chinese) via offline Bergamot, native `llama.cpp`, encrypted desktop offload, or AI; bilingual EPUB export; offline Pinyin, offline English phonics, built-in & MDict dictionaries, grammar breakdowns, spaced-repetition vocabulary |
| **Audio & Video** | Online neural TTS or native offline TTS (`sherpa-onnx` / ZipVoice voice cloning & offline audiobook packs) with live highlight tracking and listen-while-translating; interactive transcripts, PiP, A–B loops & local desktop transcription (native `AVFoundation` audio decoding in Mac App Store builds) |
| **AI & Privacy** | Single-book, on-demand library, and web-grounded Q&A (`[1]` book & `[W1]` web citations, webpage reading, keyless multi-source default + optional BYOK/native search) with local FTS5 + vector hybrid search, structured Knowledge Wiki (Obsidian Markdown export), persistent Reading Memory, interactive approval/ask-user cards, and `.plipx` plugin integration (book/knowledge search & import, dictionary, note export); bring your own API keys (OpenAI, Claude, Gemini, DeepSeek, Qwen, GLM, Kimi, MiniMax, Mistral) or local Ollama; Private Shelf strict isolation from AI indexing, wiki, memory, web access, and external plugins |
| **Sync, Backup & Plugins** | Local-first storage with optional user-owned WebDAV sync & LAN peer acceleration; full local ZIP backups & Markdown export; official modular plugins (`plip.ai`, `plip.notes`) plus decentralized, sandboxed, Ed25519-signed `.plipx` third-party source plugins |

## Screenshots

<table>
  <tr>
    <td width="50%" align="center">
      <img src="server/plip-reading-en.webp" alt="Reading view" width="100%">
      <sub><strong>Read</strong> · Paper textures, custom typography, PDF &amp; comics</sub>
    </td>
    <td width="50%" align="center">
      <img src="server/plip-translation-en.webp" alt="Translation and study view" width="100%">
      <sub><strong>Translation &amp; Study</strong> · Bilingual reading, inline glosses &amp; grammar</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="server/plip-notes-en.webp" alt="Notes and highlights view" width="100%">
      <sub><strong>Notes &amp; Highlights</strong> · Color-coded highlights, thoughts &amp; export</sub>
    </td>
    <td width="50%" align="center">
      <img src="server/plip-ai-en.webp" alt="AI companion and library Q&amp;A view" width="100%">
      <sub><strong>AI &amp; Knowledge Base</strong> · Cited answers across your library</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="server/plip-plugins-en.webp" alt="Modular plugins view" width="100%">
      <sub><strong>Modular Plugins</strong> · Toggle built-in modules &amp; install <code>.plipx</code> sources</sub>
    </td>
    <td width="50%" align="center">
      <img src="server/plip-sync-en.webp" alt="Local-first sync and backup view" width="100%">
      <sub><strong>Local-First &amp; Sync</strong> · WebDAV cloud sync, local backup &amp; vocabulary</sub>
    </td>
  </tr>
</table>

## Quick Start

1. Install Plip on **macOS (Apple Silicon)**, **Windows**, **Linux**, **Android**, or **iOS (TestFlight)**, or open the **Web Reader** (PWA) directly — no account required.
   [Download Page](https://plip.ycheung.cn/) · [GitHub Releases](https://github.com/pskishere/plip/releases/latest) · [iOS Beta](https://testflight.apple.com/join/ZxvZvK7W) · [Web Reader](https://plip.ycheung.cn/app/)
2. Click **Import** (or use **Wi-Fi Transfer** in native apps) and select any ebook, PDF, comic archive, or local audio/video file to start reading.
3. *(Optional)* Configure **Settings → Download Route** for automatic global/China mirror selection with SHA-256 verification and resumable downloads ([Mirror Guide](docs/domestic-mirror.md#en)).

## FAQ Highlights

- **Does Plip require an account or upload books to a vendor cloud?**
  No. Books, notes, translations, and offline models stay local on your device by default. Optional multi-device sync writes directly to your own WebDAV server, and Private Shelf books in native apps are excluded from sync, default backups, AI indexing, and external plugins. See the [Privacy Policy](https://plip.ycheung.cn/privacy).
- **Can I read scanned PDFs and translate books offline?**
  Yes. Scanned PDFs support offline Apple Vision OCR on macOS/iOS and AI vision-model OCR on all platforms. Bilingual translation works offline via Bergamot or native `llama.cpp` models (plus encrypted desktop offload or online AI), with bilingual EPUB export.
- **Does the AI assistant work with local Ollama or my own API keys?**
  Yes. Plip supports local Ollama (chat and embeddings), OpenAI-compatible endpoints, and major providers (OpenAI, Claude, Gemini, DeepSeek, Qwen, GLM, Kimi, MiniMax, Mistral), backed by local SQLite FTS5 + vector hybrid search in native apps. You can also disable the built-in AI module entirely.
- **How do `.plipx` plugins and App Store builds differ?**
  The official plugin directory distributes first-party modular packages (`plip.ai`, `plip.notes`). In standalone desktop, Android, non-App-Store iOS, and Web builds, you can also subscribe to independent third-party `.plipx` plugin repositories (`github:<owner>/<repo>` or static HTTPS `registry.json` URLs) verified with SHA-256 and Ed25519 signatures and executed inside a restricted Web Worker. App Store builds (`mode === 'app-store'`) statically omit external plugin loading and third-party media download sidecars, using native macOS `AVFoundation` audio decoding for local transcription.
- **How can I back up or export my library?**
  Export full local ZIP backups (`plip-backup-v1`, including books, chapters, shelves, annotations, settings, vocabulary, custom fonts, and optional originals), export notes to Markdown, or export translated EPUBs and offline audiobook packs.

Read the complete [FAQ](docs/faq.md) for detailed answers, or use [`llms.txt`](https://plip.ycheung.cn/llms.txt) for a structured machine-readable overview.

## Documentation

- [Frequently Asked Questions (EN / 简体中文)](docs/faq.md)
- [Plugin Development Guide (English)](docs/plugin-development/README.en.md) · [插件开发文档（简体中文）](docs/plugin-development/README.md)
- [Domestic Mirror & Network-Aware Download Guide (EN / 简体中文)](docs/domestic-mirror.md)
- [Control Service & Self-Hosting Notes](docs/plip-control.md)

## Development

Development requires **Node.js 24**, **pnpm 12.23.0**, and the **Rust toolchain** (for Tauri native builds).

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Common commands:

- `pnpm typecheck` / `pnpm test` / `pnpm build` — type-check, run the Node test suite, and build the web reader.
- `pnpm app:dev` / `pnpm app:build` — develop or package standalone desktop builds with Tauri ([Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)).
- `pnpm app:store:mac` / `pnpm app:store:ios` — build App Store distribution packages (external plugins and third-party download sidecars statically omitted).
- `pnpm app:ios:dev` / `pnpm app:android:dev` — run on iOS or Android targets.
- `pnpm app:android:eink` — build the lightweight Android E-Ink APK (E-Ink monochrome zero-motion mode enabled by default, universal 64/32-bit without heavy local model runtimes).
- `pnpm build:bump` — bump the unified build number across desktop, iOS, Android, Android E-Ink, and official built-in plugins (`plip.ai`, `plip.notes` synced to `<major>.<minor>.<build>`).
- `pnpm plugins:build` — build official feature plugins (`plip.ai`, `plip.notes`) and generate `packages/plugins/`.

To create and publish independent third-party `.plipx` source plugins (book catalogs, media feeds, dictionaries, or note exporters), read the [English Plugin Development Guide](docs/plugin-development/README.en.md) or browse the [Official Plugin Directory](https://plip.ycheung.cn/plugins/).

## Credits

- On-device translation uses Bergamot Translator under the Mozilla Public License 2.0 ([Source](https://github.com/browsermt/bergamot-translator/tree/8cc5d0495479c9ec56eafafd6bcd7fb5b929ca98) · [License](https://mozilla.org/MPL/2.0/)) and [llama.cpp](https://github.com/ggml-org/llama.cpp) for native local models.
- Native offline narration and speech-to-text transcription use [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx).
