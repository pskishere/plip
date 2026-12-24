<p align="center"><img src="public/plip-logo-192.png" width="80" alt="Plip"></p>

<h1 align="center">Plip</h1>

<p align="center"><strong>A local-first reader for ebooks, PDFs, and comics.</strong></p>

<p align="center">
  <a href="https://plip.ycheung.cn/">Download</a> ·
  <a href="https://plip.ycheung.cn/app/">Web reader</a> ·
  <a href="https://testflight.apple.com/join/ZxvZvK7W">iOS beta</a>
</p>

<p align="center"><img src="docs/screenshots/library.png" width="900" alt="Plip bookshelf on macOS"></p>

## What you can do

- **Library.** Import EPUB, PDF, MOBI, TXT, and CBZ or ZIP comics. Your library and progress are stored on your device.
- **Reading and notes.** Switch between single pages, two-page spreads, and scrolling. Highlight passages, add notes, and bookmark your place.
- **Narration and translation.** Listen with text-to-speech. See translations as you read or translate an entire book.
- **AI questions.** Connect an AI model to ask questions about a book or search across your library.

## Quick start

1. Download the Mac app for Apple silicon or open the web reader. [Mac releases](https://github.com/pskishere/plip/releases/latest) · [Web reader](https://plip.ycheung.cn/app/)
2. Choose **Import** and pick a book or comic archive. You can import and read without an account.

## Development

Use Node.js 24 and pnpm 12.23.0.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Run `pnpm app:dev` for the desktop app after setting up Tauri. Run `pnpm test` to check the project or `pnpm app:build` to build a local desktop package. [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/)

## Credits

- Online book search draws on zlib. [heartleo/zlib](https://github.com/heartleo/zlib)
- On-device translation uses Bergamot Translator under the Mozilla Public License 2.0. [Source](https://github.com/browsermt/bergamot-translator/tree/8cc5d0495479c9ec56eafafd6bcd7fb5b929ca98) · [License](https://mozilla.org/MPL/2.0/)
