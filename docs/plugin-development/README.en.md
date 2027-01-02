# Plip Plugin Development Guide

> **Language:** **English** · [简体中文](./README.md)

Plip extends **book catalogs**, **media feeds**, **external dictionaries**, and **note export targets** through **`.plipx`** source plugins — deterministic ZIP archives (`manifest.json` + single CommonJS `index.js` + optional icon) verified with **SHA-256** and **Ed25519** signatures, executed inside an isolated **Web Worker** with explicit public HTTPS `manifest.domains` allowlists, SSRF blocking, host-managed encrypted secrets, and strict Private Shelf isolation.

- Official modular feature directory (`plip.ai`, `plip.notes`): [plip.ycheung.cn/plugins/](https://plip.ycheung.cn/plugins/)
- Third-party external source plugins are maintained in independent decentralized repositories and subscribed to via static HTTPS `registry.json` feeds or `github:<owner>/<repo>`.

---

## Design Principle

Plip follows a clear separation of responsibilities — **heavy native capabilities and UI stay in the host; third-party plugins stay lightweight and protocol-focused**:

- **Host provides:** Ebook/PDF/comic/web readers, audio/video playback & background playback, local ASR transcription, embedded sign-in WebViews across Desktop/Android/iOS, encrypted credential/secret vaults (Rust AES-256-GCM on native; isolated IndexedDB on Web), streaming file downloads, local database, WebDAV sync, and all native UI.
- **Plugin provides:** A single CommonJS `index.js` + `manifest.json` implementing search, URL resolution, dictionary lookup, or note export protocols — zero build tooling required.

> [!NOTE]
> First-party UI modules (`plip.notes`, `plip.ai`) use `kind: "feature"` inside the host runtime. Custom React UI (`feature`) plugins are currently reserved for trusted first-party modules (see [Architecture Review & Roadmap](../plugin-architecture/09-architecture-review-and-roadmap.md)).

---

## 1. Supported External Plugin Capabilities

| Plugin Type | `capabilities` | Host-Rendered UI & Integration |
| :--- | :--- | :--- |
| **Book Source** | `book-search`, `book-download` | Dedicated workspace tab, compact bookshelf search fallback, Command Palette entry, cover rendering, login form, streaming download & auto-import, plus automatic **AI Assistant** book search & bookshelf import |
| **Media Source** | `media-resolve`, `media-collection`, `media-subtitles` | Bookshelf media-source toolbar button, pasted-URL auto-routing (`urlMatchPatterns`), subscriptions/playlists drawer, native WebView login, player & subtitle/ASR pipeline |
| **External Dictionary** | `dictionary-lookup` | Parallel dictionary tab in the reader's `WordLookupDrawer` with phonetics, audio playback, definitions, and attribution, plus automatic **AI Assistant** lookup |
| **Note Export Target** | `export-target` | Export menu entry in Notes Center & Reader Notes drawer, declarative settings drawer (with encrypted `secret` fields), result Toast & external URL launch, plus automatic **AI Assistant** note export for non-private books |

---

## 2. Platform & Distribution Matrix

| Platform / Channel | External `.plipx` Source Plugins | Notes |
| :--- | :---: | :--- |
| **Desktop** (standalone macOS / Windows / Linux) | ✅ | Embedded WebView login, encrypted Rust secret vault, streaming downloads |
| **Android** (sideload APK) | ✅ | Embedded WebView login, encrypted Rust secret vault, streaming downloads |
| **iOS** (non-App-Store builds) | ✅ | Embedded WebView login, encrypted Rust secret vault, streaming downloads |
| **Web Reader (PWA)** | ✅ | Requires `"web"` in `manifest.platforms`; runs in browser Web Worker via same-origin `/api/plugin/*` proxy; `webview-cookies` and `sapisidhash` are native-only |
| **App Store Builds** (`mode === 'app-store'`) | ❌ | All external plugin loading code is statically excluded at compile and bundle time |

---

## 3. 5-Minute Quickstart

Create a directory containing `manifest.json`, `index.js`, and an optional monochrome `icon.svg`:

```text
demo-dict/
├── manifest.json
├── icon.svg
└── index.js
```

**`manifest.json`**:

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
    "en": {
      "name": "Free Dictionary",
      "description": "Look up English definitions, phonetics, and examples"
    },
    "zh-CN": {
      "name": "英文免费词典",
      "description": "划词时查询英文音标、释义与例句"
    }
  },
  "entry": "index.js",
  "icon": "icon.svg"
}
```

**`index.js`**:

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

    const data = JSON.parse(res.bodyText);
    const first = Array.isArray(data) ? data[0] : null;
    if (!first) return null;
    return {
      phonetic: first.phonetic || '',
      meanings: (first.meanings || []).map((m) => ({
        partOfSpeech: m.partOfSpeech,
        definitions: (m.definitions || []).map((d) => ({
          definition: d.definition,
          example: d.example,
        })),
      })),
      attribution: 'Free Dictionary API',
    };
  },
};
```

---

## 4. Packaging, Ed25519 Signing & Publishing

### Pack a deterministic `.plipx` archive

```bash
node --import ./scripts/ts-resolve-register.mjs scripts/pack-plipx.mjs ./demo-dict ./dist
```

### Generate an Ed25519 signing keypair

```bash
node scripts/plugin-signing.mjs keygen --key-id my-publisher-2026 --out ./publisher-signing.pem
```

Keep the `.pem` private key strictly outside Git (for example in GitHub Actions Secrets as `PLIP_PLUGIN_SIGNING_KEY`). The signing payload uses the canonical domain-separated format:

```text
plip-plugin-v1
<plugin_id>
<version>
<sha256_hex_lowercase>
```

### Build a signed `registry.json` feed

```bash
PLIP_PLUGIN_SIGNING_KEY_FILE=./publisher-signing.pem \
PLIP_PLUGIN_SIGNING_KEY_ID=my-publisher-2026 \
node --import ./scripts/ts-resolve-register.mjs scripts/build-plugin-registry.mjs \
  ./dist \
  https://github.com/<owner>/<repo>/releases/download/plugins-latest \
  "My Plugin Source"
```

### Subscribe in Plip

Upload `*.plipx` and `registry.json` to any public HTTPS static host or a GitHub Release tagged `plugins-latest` (`--latest=false`). Users can subscribe in **Settings → Plugins → Add Source** with either:
- `github:<owner>/<repo>` (or `github:<owner>/<repo>@<tag>`)
- `https://<your-host>/.../registry.json`

---

## 5. Detailed Specifications

Full field-by-field references are available in the companion specifications (Chinese with TypeScript interfaces):
- [Manifest Schema, Host UI & Security Model](./manifest-and-security.md)
- [Source Plugin Runtime (`host.*` RPC) & Capability Contracts](./source-plugins.md)
- [Testing, Diagnostics, Signing & Publishing](./testing-and-publishing.md)
