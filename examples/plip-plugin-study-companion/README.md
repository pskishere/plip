# Plip Study Companion (Reference Source Plugin)

A standalone third-party Plip **Source Plugin** example (`example.study-companion`) with **zero Plip internal imports**, **zero external network calls**, and full **Agoric SES `Compartment`** compatibility.

## Capabilities Demonstrated

| Capability | Exported Method | Description |
| :--- | :--- | :--- |
| `declarative-ui` | `renderCard(req)` | Returns a schema-validated `PlipUiSpec` (`version: 1`) card with `badge`, `text`, `comparison_table`, `quiz_card`, and safe `action_bar` (`copy_text`, `send_prompt`). |
| `knowledge-source` | `searchKnowledge(req)` | Searches bundled offline study-method flashcards and concept notes (`items` normalized at the host boundary). |
| `dictionary-lookup` | `lookupWord(req)` *(aliased as `lookup`)* | Returns structured `DictionaryLookupResult` entries for sample study terms (`microkernel`, `rag`, `ocap`, `epistemology`, `metacognition`, `heuristic`) plus offline morpheme decomposition fallback for any word. |

## Local Verification

Run Plip's standalone plugin verifier directly against this directory:

```bash
node --import ./scripts/ts-resolve-register.mjs scripts/verify-plugin.mjs examples/plip-plugin-study-companion
```

The verifier validates:
1. Package hygiene and SVG safety (`manifest.json`, `icon.svg`, no symlinks or traversal paths).
2. Manifest schema (`id`, `version`, `minAppVersion`, `platforms`, `capabilities`, `domains`, `aiHints`).
3. Static forbidden syntax scan (`import()` / `import.meta`).
4. Live boot inside a real **Agoric SES `lockdown()` + `Compartment`** sandbox.
5. Capability method presence and live smoke invocations validated through `normalizeDeclarativeCardResult`, `parsePlipUiSpec`, and `normalizeExternalKnowledgeResult`.

## Design Constraints for Third-Party Source Plugins

- Pure CommonJS (`module.exports = { ... }`) with `'use strict'`.
- Never mutate built-in prototypes (`Object.prototype`, `Array.prototype`, etc.) — SES freezes all primordials.
- Never use dynamic `import()`, `import.meta`, `eval`, or `new Function`.
- Keep `domains: []` when your plugin works completely offline.
