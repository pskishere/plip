# Chrome Web Store Listing — Plip Reader

> Last Updated: 2027-01-02

## Store Listing

**Extension Name** [REQUIRED]
Plip Reader

**Short Description** [REQUIRED]
Turn any webpage into a clean, book-like reading view with paper textures, offline & AI bilingual translation, highlights, and notes.

**Detailed Description** [REQUIRED]
Turn any web article into a calm, distraction-free Plip reading page with one click — and return to the exact spot on the original page whenever you press Esc.

Key Features
Clean article view with book-grade typography: choose from light paper, warm sepia, or dark themes with optional paper grain textures, customizable accent colors, interface palettes, custom font sizes, line spacing, page width, single-page, two-column spread, or continuous scroll modes, and Simplified/Traditional Chinese conversion.
Interactive region picker: if a page has an unusual layout, click "Pick article area" from the top menu (or use the right-click menu) to click the exact article section you want to read.
Selection reading & Markdown export: highlight any passage on a webpage to open only that selection, or copy the cleaned full article as Markdown with one click.
Bilingual translation & language study: translate articles inline or side-by-side using free offline language packs that run directly on your device, or connect your own AI model API key / local Ollama with automatic model listing. Includes offline Chinese pinyin and English phonics annotations.
Built-in read-aloud narration: listen to articles using your browser's system voices with live paragraph highlighting, adjustable playback speed, and a compact floating player bar.
Persistent highlights, thoughts, reading position & history: mark passages in multiple colors, write margin notes, add bookmarks, resume long articles where you left off, browse your reading and notes history, and export all saved notes as Markdown.
Instant return: read inside a full-screen overlay that matches your chosen paper color with zero flash, press Esc (or Alt+R) to return instantly to the original page without losing scroll position, or pop the article out into its own tab.

How to Use
1. Open any article, blog post, or documentation page in Chrome.
2. Click the Plip Reader icon in the toolbar (or press Alt+R / Option+R).
3. Customize paper color, typography, layout, or toggle bilingual translation and notes from the reading controls.
4. Right-click any page or text selection to open the full article, selected text, or visual area picker.
5. Press Esc or click "Page" to return to the original webpage immediately.

Privacy & Permissions
Plip Reader runs locally in your browser with no account required. Reading preferences, highlights, bookmarks, and notes are stored locally on your device. Pages are only read after you explicitly click the extension icon, shortcut, or context menu item — never automatically in the background. Optional AI translation only sends text to the model endpoint you configure.

Support & Feedback
Homepage: https://plip.ycheung.cn/
Issues & Source: https://github.com/pskishere/plip

**Category** [REQUIRED]
Productivity

**Single Purpose** [REQUIRED]
Converts the currently open webpage into a clean, customizable book-style reading view with highlights, notes, and bilingual translation.

**Primary Language** [REQUIRED]
Chinese (Simplified) — with built-in English, Traditional Chinese, and Japanese interface localization.

## Graphics & Assets

| Asset | Dimensions | Status | Filename |
|-------|-----------|--------|----------|
| Store Icon [REQUIRED] | 128×128 PNG | ✅ Ready | `dist-extension/icons/icon-128.png` |
| Screenshot 1 [REQUIRED] | 1280×800 PNG | ⬜ Not created | Capture clean article view in sepia paper texture |
| Screenshot 2 [RECOMMENDED] | 1280×800 PNG | ⬜ Not created | Capture bilingual inline translation & study panel |
| Screenshot 3 [RECOMMENDED] | 1280×800 PNG | ⬜ Not created | Capture typography, dark paper & two-column spread |
| Screenshot 4 | 1280×800 PNG | ⬜ Not created | Capture highlights, margin thoughts & Markdown export |
| Screenshot 5 | 1280×800 PNG | ⬜ Not created | Capture visual element picker selecting an article block |
| Small Promo Tile [RECOMMENDED] | 440×280 PNG | ⬜ Not created | Plip brand card on warm paper surface |
| Marquee Promo Tile | 1400×560 PNG | ⬜ Not created | Optional featured banner |

### Screenshot Notes
- Screenshot 1: Show a real long-form article rendered in Plip's warm paper view with clean typography and the top return bar visible.
- Screenshot 2: Show an English article with Chinese inline bilingual translation active alongside the translation panel.
- Screenshot 3: Show dark mode two-column spread with the Appearance panel open (paper color swatches, texture toggle, font & spacing controls).
- Screenshot 4: Show multi-color highlights and the Notes drawer with Markdown export ready.
- Screenshot 5: Show the interactive region picker highlighting an article container on a webpage.

## Permissions Justification

| Permission | Type | Justification |
|------------|------|---------------|
| `activeTab` | permissions | Grants temporary, user-initiated access to the currently active tab only when the user clicks the toolbar icon, presses the keyboard shortcut, or chooses a right-click menu item so the extension can extract the visible article and display the reader overlay without requiring broad `<all_urls>` host access. |
| `scripting` | permissions | Injects the article extractor, visual region picker, and reader overlay container into the active tab on demand after explicit user action. |
| `storage` | permissions | Saves the user's reading typography preferences, theme settings, optional user-provided AI endpoint settings locally across sites, and temporarily passes the captured article snapshot from the active tab to the reader view during the current session. |
| `contextMenus` | permissions | Adds right-click menu options ("Read this page with Plip", "Pick article area with Plip", and "Read selection with Plip") so users can launch reader mode directly from the page or selected text. |

## Privacy & Data Use

### Data Collection

**Does the extension collect user data?** No

Plip Reader does not collect, transmit to developer servers, or sell user data. All article parsing, typography settings, highlights, bookmarks, and notes stay locally on the user's device. If the user chooses to download an offline translation language pack, the extension fetches public Mozilla translation model files; if the user voluntarily enters their own AI provider API key and starts AI translation, only the text the user translates is sent directly to the user's chosen AI provider.

| Data Type | Collected? | Transmitted Off-Device? | Purpose | Shared with Third Parties? |
|-----------|-----------|------------------------|---------|---------------------------|
| Personally identifiable info | No | No | N/A | No |
| Health info | No | No | N/A | No |
| Financial info | No | No | N/A | No |
| Authentication info | No | User-configured AI API keys are stored locally and sent only as auth headers to the user's chosen AI endpoint when AI translation is triggered | Optional BYOK AI translation | No (sent only to user's selected provider) |
| Personal communications | No | No | N/A | No |
| Location | No | No | N/A | No |
| Web history | No | No | N/A | No |
| User activity | No | No | N/A | No |
| Website content | Locally processed on user action | Only if the user explicitly configures an AI API and requests AI translation on an article | Clean reader rendering & user-initiated translation | No |

### Data Use Certification
- [x] Data is NOT sold to third parties
- [x] Data is NOT used for purposes unrelated to the extension's core functionality
- [x] Data is NOT used for creditworthiness or lending purposes

## Privacy Policy

**Privacy Policy URL** [REQUIRED]
https://plip.ycheung.cn/privacy

## Distribution

**Visibility**: Public
**Regions**: All regions

## Developer Info

**Publisher Name** [REQUIRED]
Plip

**Contact Email** [REQUIRED]
<!-- Fill in your verified Chrome Web Store developer contact email before submitting -->

**Support URL / Email** [RECOMMENDED]
https://github.com/pskishere/plip/issues

**Homepage URL** [RECOMMENDED]
https://plip.ycheung.cn/

## Version History

| Version | Date | Changes | Status |
|---------|------|---------|--------|
| 1.0.2 | 2027-01-02 | Full Plip V4 UI alignment: unified top bar overflow menu, sliding-pill Preferences & AI drawer (accent colors, shell palette, interface language, mirror route, provider logos & model fetcher), V4 reading/notes history cards, browser TTS mini-player with live highlight, authenticated image fallback, per-URL scroll resume, and slimmed bundle. | Draft |

## Review Notes

### Known Issues / Limitations
- Chrome restricts extensions from running on internal browser pages (`chrome://`, `edge://`, Chrome Web Store). The extension displays a brief indicator badge on restricted pages instead of failing silently.
- Pages with very strict Content Security Policy headers that block embedded extension frames automatically fall back to opening the reader view in a new browser tab.
- Build command for store package: `pnpm ext:zip` (outputs `dist-extension-plip-reader-v<version>.zip`, excluding `.git/`, `node_modules/`, `.env`, `CHROMEWEBSTORE.md`, and source maps).

### Rejection History
None yet.
