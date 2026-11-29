# Plip

Plip is a local-first reader for ebooks, documents, and comics. Import EPUBs, PDFs, and more, then highlight passages, take notes, or listen as you read. Your library and reading progress stay on your device.

![Plip library on macOS](docs/screenshots/library.png)

## Install

Download Plip from [the official website](https://plip.ycheung.cn/). On macOS, open the DMG and drag Plip into Applications. Test builds are under **Actions → Package Plip → Artifacts**.

## Run from source

With Node.js 24 and pnpm 12.23.0 installed, run these commands from the project folder.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

Open the local URL shown in your terminal. To run the desktop app, install the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) and run `pnpm app:dev`.

Run `pnpm test` for the tests or `pnpm app:build` to package a local desktop build.

## Credits

Online book search draws on [heartleo/zlib](https://github.com/heartleo/zlib).
On-device translation uses [Bergamot Translator source](https://github.com/browsermt/bergamot-translator/tree/8cc5d0495479c9ec56eafafd6bcd7fb5b929ca98), available under the [Mozilla Public License 2.0](https://mozilla.org/MPL/2.0/).
