#!/usr/bin/env node
/**
 * Standalone Plip Plugin Verification CLI & Library.
 *
 * Verifies a Plip plugin directory or `.plipx` ZIP archive across:
 *   1. Archive / directory hygiene (no symlinks, path traversal, oversized files, unsafe SVGs)
 *   2. Manifest contract (`source`, `feature`, or zero-JS `resource` pack)
 *   3. Kind-specific deep verification:
 *      - `resource`: zero executable/script files, JSON parsing, strict CSS color safety,
 *        prompt template bounds, and locale bounds
 *      - `source`: static forbidden syntax scan, live Agoric SES `lockdown()` + `Compartment`
 *        boot, capability method checks, and host-boundary-validated smoke calls
 *      - `feature`: static forbidden syntax scan and production JSX runtime check
 *
 * Usage:
 *   node --import ./scripts/ts-resolve-register.mjs scripts/verify-plugin.mjs <path-to-plugin-dir-or-plipx> [--json]
 */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { strFromU8, unzipSync } from 'fflate';
import {
  isSafePublicHttpsUrl,
  normalizeDeclarativeCardResult,
  parsePlipUiSpec,
} from '../src/core/plugins/declarativeUi.ts';
import {
  encodePluginIconDataUrl,
  isSafePluginSvgMarkup,
} from '../src/core/plugins/pluginRegistry.ts';
import {
  createPluginSandbox,
  findForbiddenPluginSyntax,
} from '../src/core/plugins/sandboxRunner.ts';
import {
  isValidPluginId,
  normalizeExternalKnowledgeResult,
  VALID_FEATURE_CAPABILITIES,
  VALID_SOURCE_CAPABILITIES,
  VALID_SOURCE_PLATFORMS,
  validatePluginAiHints,
} from '../src/core/plugins/sourceProtocol.ts';

const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 16 * 1024 * 1024;
const MAX_FILE_COUNT = 128;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
const MAX_RESOURCE_JSON_BYTES = 1024 * 1024;

const VALID_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const VALID_DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const VALID_ICON_EXT_RE = /\.(?:svg|png|webp)$/i;
const VALID_RESOURCE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VALID_LOCALE_TAG_RE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/;
const VALID_LOCALE_KEY_RE = /^[A-Za-z0-9._-]{1,128}$/;

const VALID_RESOURCE_CAPABILITIES = new Set([
  'reader-theme',
  'prompt-templates',
  'locale-pack',
]);

const OFFLINE_CAPABLE_SOURCE_CAPABILITIES = new Set([
  'declarative-ui',
  'knowledge-source',
  'dictionary-lookup',
]);

const VALID_RESOURCE_KEYS = new Set(['theme', 'prompts', 'locale']);

const FORBIDDEN_RESOURCE_EXTENSIONS = new Set([
  '.js',
  '.mjs',
  '.cjs',
  '.jsx',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.wasm',
  '.html',
  '.htm',
  '.xhtml',
  '.css',
  '.sh',
  '.bash',
  '.zsh',
  '.py',
  '.rb',
  '.php',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.bat',
  '.cmd',
  '.ps1',
  '.vbs',
  '.jar',
]);

const CAPABILITY_METHOD_REQUIREMENTS = {
  'declarative-ui': ['renderCard'],
  'knowledge-source': ['searchKnowledge'],
  'dictionary-lookup': ['lookupWord', 'lookup'],
  'book-search': ['search'],
  'book-download': ['resolveDownload'],
  'media-resolve': ['resolve', 'resolveMedia'],
  'media-collection': ['resolveCollection'],
  'media-subtitles': ['fetchCaptions'],
  'export-target': ['exportNotes'],
};

const VALID_PROMPT_SURFACES = new Set(['selection', 'agent', 'reader', 'library', 'all']);
const REQUIRED_THEME_COLOR_FIELDS = ['background', 'surface', 'text', 'mutedText', 'accent', 'selectionBg'];
const NON_COLOR_THEME_FIELDS = new Set(['id', 'label', 'appearance', 'description']);

const EXTRA_FORBIDDEN_SVG_RE =
  /<script\b|(?:^|[\s"'/])on[a-z]+\s*=|javascript:|vbscript:|data:text\/html|\b(?:xlink:)?href\s*=\s*["']\s*(?:https?:|\/\/|javascript:)|url\(\s*["']?\s*(?:https?:|\/\/|javascript:)|@import\b/i;

const CSS_DANGEROUS_RE = /url\s*\(|expression\s*\(|var\s*\(|@import|javascript:|vbscript:|;|[{}<>\\]|\/\*|\*\/|[\r\n\u0000-\u001f]/i;
const CSS_HEX_COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
const CSS_RGB_COLOR_RE =
  /^rgba?\(\s*([0-9]+(?:\.[0-9]+)?%?)\s*(?:,|\s)\s*([0-9]+(?:\.[0-9]+)?%?)\s*(?:,|\s)\s*([0-9]+(?:\.[0-9]+)?%?)(?:\s*(?:,|\/)\s*([0-9]*\.?[0-9]+%?))?\s*\)$/i;
const CSS_HSL_COLOR_RE =
  /^hsla?\(\s*([0-9]+(?:\.[0-9]+)?)(?:deg|rad|grad|turn)?\s*(?:,|\s)\s*([0-9]+(?:\.[0-9]+)?)%\s*(?:,|\s)\s*([0-9]+(?:\.[0-9]+)?)%(?:\s*(?:,|\/)\s*([0-9]*\.?[0-9]+%?))?\s*\)$/i;
const CSS_OK_COLOR_RE =
  /^ok(?:lch|lab)\(\s*[0-9.+-]+%?\s+[0-9.+-]+%?\s+[0-9.+-]+(?:deg|rad|grad|turn)?(?:\s*\/\s*[0-9.]+%?)?\s*\)$/i;

let cachedSesLockdownSource = null;

function getRealSesLockdownSource() {
  if (cachedSesLockdownSource !== null) return cachedSesLockdownSource;
  const sesPath = fileURLToPath(
    new URL('../node_modules/ses/dist/lockdown.umd.min.js', import.meta.url),
  );
  cachedSesLockdownSource = readFileSync(sesPath, 'utf8');
  return cachedSesLockdownSource;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isBlockedHostname(host) {
  const lower = host.toLowerCase();
  return (
    lower === 'localhost'
    || lower.endsWith('.localhost')
    || lower.endsWith('.local')
    || lower === 'internal'
    || lower.endsWith('.internal')
    || lower === 'home.arpa'
    || lower.endsWith('.home.arpa')
  );
}

function isSafeDomainPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > 253) return false;
  if (pattern.includes('://') || pattern.includes('/') || pattern.includes(':')) return false;
  const host = pattern.startsWith('*.') ? pattern.slice(2) : pattern;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  const tld = labels[labels.length - 1];
  if (!tld || tld.length < 2 || !/^[A-Za-z]+$/.test(tld)) return false;
  if (isBlockedHostname(host)) return false;
  return labels.every((label) => VALID_DOMAIN_LABEL_RE.test(label));
}

function isValidUrlMatchPattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length > 256 || !pattern.startsWith('https://')) {
    return false;
  }
  const rest = pattern.slice('https://'.length);
  const slash = rest.indexOf('/');
  if (slash <= 0) return false;
  const host = rest.slice(0, slash);
  const path = rest.slice(slash);
  // eslint-disable-next-line no-control-regex
  return isSafeDomainPattern(host) && path.startsWith('/') && !/[\u0000-\u0020\u007f]/.test(path);
}

function isSafeRelativePath(relPath) {
  if (typeof relPath !== 'string' || !relPath || relPath.length > 240) return false;
  if (relPath.startsWith('/') || relPath.includes('\\') || relPath.includes('\0')) return false;
  if (/^[A-Za-z]:/.test(relPath)) return false;
  const segments = relPath.split('/');
  return segments.every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}

function getLowerExtension(filePath) {
  const base = filePath.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot).toLowerCase();
}

function formatByteSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function isSafeCssColor(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 80) return false;
  if (CSS_DANGEROUS_RE.test(trimmed)) return false;
  if (trimmed.toLowerCase() === 'transparent') return true;
  if (CSS_HEX_COLOR_RE.test(trimmed)) return true;

  const rgbMatch = CSS_RGB_COLOR_RE.exec(trimmed);
  if (rgbMatch) {
    for (let i = 1; i <= 3; i += 1) {
      const token = rgbMatch[i];
      if (token.endsWith('%')) {
        const pct = Number(token.slice(0, -1));
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) return false;
      } else {
        const num = Number(token);
        if (!Number.isFinite(num) || num < 0 || num > 255) return false;
      }
    }
    if (rgbMatch[4] !== undefined) {
      const alpha = rgbMatch[4];
      if (alpha.endsWith('%')) {
        const pct = Number(alpha.slice(0, -1));
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) return false;
      } else {
        const num = Number(alpha);
        if (!Number.isFinite(num) || num < 0 || num > 1) return false;
      }
    }
    return true;
  }

  const hslMatch = CSS_HSL_COLOR_RE.exec(trimmed);
  if (hslMatch) {
    const s = Number(hslMatch[2]);
    const l = Number(hslMatch[3]);
    if (!Number.isFinite(s) || s < 0 || s > 100) return false;
    if (!Number.isFinite(l) || l < 0 || l > 100) return false;
    if (hslMatch[4] !== undefined) {
      const alpha = hslMatch[4];
      if (alpha.endsWith('%')) {
        const pct = Number(alpha.slice(0, -1));
        if (!Number.isFinite(pct) || pct < 0 || pct > 100) return false;
      } else {
        const num = Number(alpha);
        if (!Number.isFinite(num) || num < 0 || num > 1) return false;
      }
    }
    return true;
  }

  if (CSS_OK_COLOR_RE.test(trimmed)) return true;

  return false;
}

/**
 * Inspect ZIP Central Directory headers before inflation to catch path traversal,
 * absolute paths, symlinks, duplicate entries, and zip bombs without decompressing.
 */
function inspectZipCentralDirectory(bytes) {
  const errors = [];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // Locate End of Central Directory signature (0x06054b50) within trailing 64 KiB + 22 bytes.
  const minEocdOffset = Math.max(0, bytes.byteLength - (0xffff + 22));
  let eocdOffset = -1;
  for (let i = bytes.byteLength - 22; i >= minEocdOffset; i -= 1) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    errors.push('Invalid ZIP archive: End of Central Directory header not found');
    return errors;
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdSize = view.getUint32(eocdOffset + 12, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  if (cdOffset + cdSize > bytes.byteLength) {
    errors.push('Invalid ZIP archive: Central Directory bounds exceed archive size');
    return errors;
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });
  const seen = new Set();
  let offset = cdOffset;
  let fileCount = 0;
  let declaredUnpackedBytes = 0;

  for (let idx = 0; idx < totalEntries && offset + 46 <= cdOffset + cdSize; idx += 1) {
    if (view.getUint32(offset, true) !== 0x02014b50) {
      errors.push('Invalid ZIP archive: malformed Central Directory entry');
      break;
    }
    const versionMadeBy = view.getUint16(offset + 4, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const nameLen = view.getUint16(offset + 28, true);
    const extraLen = view.getUint16(offset + 30, true);
    const commentLen = view.getUint16(offset + 32, true);
    const externalAttr = view.getUint32(offset + 38, true);

    if (offset + 46 + nameLen > bytes.byteLength) {
      errors.push('Invalid ZIP archive: truncated entry filename');
      break;
    }

    const rawName = decoder.decode(bytes.subarray(offset + 46, offset + 46 + nameLen));
    const isDirEntry = rawName.endsWith('/');
    const trimmedName = isDirEntry ? rawName.slice(0, -1) : rawName;

    if (rawName.includes('\0') || rawName.includes('\\')) {
      errors.push(`Unsafe archive path (backslash or null byte): ${rawName}`);
    } else if (rawName.startsWith('/') || /^[A-Za-z]:/.test(rawName)) {
      errors.push(`Absolute archive path rejected: ${rawName}`);
    } else if (trimmedName.split('/').some((seg) => seg === '..' || seg === '.' || seg === '')) {
      if (!(isDirEntry && trimmedName === '')) {
        errors.push(`Path traversal or empty segment rejected: ${rawName}`);
      }
    }

    const hostOs = versionMadeBy >> 8;
    const unixMode = (externalAttr >>> 16) & 0o170000;
    if (hostOs === 3 && unixMode === 0o120000) {
      errors.push(`Symlink entry rejected in archive: ${rawName}`);
    }

    if (!isDirEntry) {
      if (seen.has(rawName)) {
        errors.push(`Duplicate entry in archive: ${rawName}`);
      }
      seen.add(rawName);
      fileCount += 1;
      declaredUnpackedBytes += uncompressedSize;
      if (uncompressedSize > MAX_FILE_BYTES) {
        errors.push(
          `Oversized file in archive "${rawName}" (${formatByteSize(uncompressedSize)} > ${formatByteSize(MAX_FILE_BYTES)})`,
        );
      }
    }

    offset += 46 + nameLen + extraLen + commentLen;
  }

  if (fileCount > MAX_FILE_COUNT) {
    errors.push(`Too many files in archive: ${fileCount} (max ${MAX_FILE_COUNT})`);
  }
  if (declaredUnpackedBytes > MAX_UNPACKED_BYTES) {
    errors.push(
      `Unpacked archive size exceeds limit (${formatByteSize(declaredUnpackedBytes)} > ${formatByteSize(MAX_UNPACKED_BYTES)})`,
    );
  }

  return errors;
}

function loadPackageTarget(targetPath) {
  const absPath = resolve(targetPath);
  if (!existsSync(absPath)) {
    return {
      ok: false,
      sourceType: 'unknown',
      files: {},
      totalBytes: 0,
      errors: [`Target path does not exist: ${targetPath}`],
    };
  }

  let rootStat;
  try {
    rootStat = lstatSync(absPath);
  } catch (err) {
    return {
      ok: false,
      sourceType: 'unknown',
      files: {},
      totalBytes: 0,
      errors: [`Unable to inspect target path: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (rootStat.isSymbolicLink()) {
    return {
      ok: false,
      sourceType: 'unknown',
      files: {},
      totalBytes: 0,
      errors: [`Target path is a symlink (rejected): ${targetPath}`],
    };
  }

  if (rootStat.isDirectory()) {
    const files = {};
    const errors = [];
    let totalBytes = 0;
    let fileCount = 0;

    const walk = (currentDir) => {
      for (const name of readdirSync(currentDir).sort()) {
        const full = join(currentDir, name);
        const rel = relative(absPath, full).replaceAll('\\', '/');
        const info = lstatSync(full);

        if (info.isSymbolicLink()) {
          errors.push(`Symlink rejected: ${rel}`);
          continue;
        }
        if (name === '.DS_Store' && info.isFile()) {
          continue;
        }
        if (info.isDirectory()) {
          walk(full);
        } else if (info.isFile()) {
          if (!isSafeRelativePath(rel)) {
            errors.push(`Unsafe relative path rejected: ${rel}`);
            continue;
          }
          fileCount += 1;
          if (info.size > MAX_FILE_BYTES) {
            errors.push(
              `Oversized file "${rel}" (${formatByteSize(info.size)} > ${formatByteSize(MAX_FILE_BYTES)})`,
            );
            continue;
          }
          totalBytes += info.size;
          if (totalBytes > MAX_UNPACKED_BYTES) {
            errors.push(
              `Total package size exceeds limit (${formatByteSize(totalBytes)} > ${formatByteSize(MAX_UNPACKED_BYTES)})`,
            );
            continue;
          }
          files[rel] = new Uint8Array(readFileSync(full));
        } else {
          errors.push(`Unsupported non-regular file entry rejected: ${rel}`);
        }
      }
    };

    walk(absPath);
    if (fileCount > MAX_FILE_COUNT) {
      errors.push(`Too many files in directory: ${fileCount} (max ${MAX_FILE_COUNT})`);
    }
    return {
      ok: errors.length === 0,
      sourceType: 'directory',
      files,
      totalBytes,
      errors,
    };
  }

  if (rootStat.isFile()) {
    if (rootStat.size > MAX_ARCHIVE_BYTES) {
      return {
        ok: false,
        sourceType: 'archive',
        files: {},
        totalBytes: rootStat.size,
        errors: [
          `Archive exceeds 8 MiB limit (${formatByteSize(rootStat.size)} > ${formatByteSize(MAX_ARCHIVE_BYTES)})`,
        ],
      };
    }

    const archiveBytes = new Uint8Array(readFileSync(absPath));
    const errors = inspectZipCentralDirectory(archiveBytes);
    if (errors.length > 0) {
      return {
        ok: false,
        sourceType: 'archive',
        files: {},
        totalBytes: 0,
        errors,
      };
    }

    let unpacked;
    try {
      unpacked = unzipSync(archiveBytes);
    } catch (err) {
      return {
        ok: false,
        sourceType: 'archive',
        files: {},
        totalBytes: 0,
        errors: [`Failed to unzip .plipx archive: ${err instanceof Error ? err.message : String(err)}`],
      };
    }

    const files = {};
    let totalBytes = 0;
    for (const [name, data] of Object.entries(unpacked)) {
      if (name.endsWith('/')) continue;
      if (!isSafeRelativePath(name)) {
        errors.push(`Unsafe archive entry path rejected: ${name}`);
        continue;
      }
      if (data.byteLength > MAX_FILE_BYTES) {
        errors.push(
          `Oversized unpacked file "${name}" (${formatByteSize(data.byteLength)} > ${formatByteSize(MAX_FILE_BYTES)})`,
        );
        continue;
      }
      totalBytes += data.byteLength;
      files[name] = data;
    }

    const count = Object.keys(files).length;
    if (count > MAX_FILE_COUNT) {
      errors.push(`Too many unpacked files: ${count} (max ${MAX_FILE_COUNT})`);
    }
    if (totalBytes > MAX_UNPACKED_BYTES) {
      errors.push(
        `Total unpacked size exceeds limit (${formatByteSize(totalBytes)} > ${formatByteSize(MAX_UNPACKED_BYTES)})`,
      );
    }

    return {
      ok: errors.length === 0,
      sourceType: 'archive',
      files,
      totalBytes,
      errors,
    };
  }

  return {
    ok: false,
    sourceType: 'unknown',
    files: {},
    totalBytes: 0,
    errors: [`Target path must be a directory or .plipx archive: ${targetPath}`],
  };
}

function checkSvgAndIcons(files, manifest) {
  const issues = [];
  const svgFiles = Object.keys(files)
    .filter((name) => name.toLowerCase().endsWith('.svg'))
    .sort();

  for (const svgPath of svgFiles) {
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(files[svgPath]);
    } catch {
      issues.push(`${svgPath}: invalid UTF-8`);
      continue;
    }
    if (!isSafePluginSvgMarkup(text) || EXTRA_FORBIDDEN_SVG_RE.test(text)) {
      issues.push(`${svgPath}: unsafe SVG markup (scripts, event handlers, or external refs rejected)`);
    }
  }

  if (manifest && typeof manifest.icon === 'string') {
    const iconBytes = files[manifest.icon];
    if (!iconBytes) {
      issues.push(`Declared icon file missing: ${manifest.icon}`);
    } else if (!encodePluginIconDataUrl(manifest.icon, iconBytes)) {
      issues.push(`Declared icon "${manifest.icon}" failed safety/size validation`);
    }
  }

  if (issues.length > 0) {
    return {
      name: 'svg-safety',
      passed: false,
      detail: issues.join('; '),
    };
  }

  const iconNote = manifest?.icon ? ` and manifest icon (${manifest.icon})` : '';
  return {
    name: 'svg-safety',
    passed: true,
    detail: `Verified ${svgFiles.length} SVG file(s)${iconNote}`,
  };
}

function validateManifestContract(manifest, files) {
  const errors = [];
  if (!isPlainObject(manifest)) {
    return { ok: false, kind: 'unknown', errors: ['manifest.json must be a JSON object'] };
  }

  if (typeof manifest.id !== 'string' || !isValidPluginId(manifest.id)) {
    errors.push(`invalid id "${String(manifest.id ?? '')}"`);
  }
  if (typeof manifest.name !== 'string' || !manifest.name.trim() || [...manifest.name.trim()].length > 128) {
    errors.push('invalid name (must be non-empty string <= 128 chars)');
  }

  const rawKind = manifest.kind === undefined ? 'source' : manifest.kind;
  const kind = rawKind === 'source' || rawKind === 'feature' || rawKind === 'resource' ? rawKind : 'unknown';
  if (kind === 'unknown') {
    errors.push(`invalid kind "${String(rawKind)}" (expected "source", "feature", or "resource")`);
  }

  if (typeof manifest.version !== 'string' || !VALID_SEMVER_RE.test(manifest.version)) {
    errors.push(`invalid semver version "${String(manifest.version ?? '')}"`);
  }
  if (typeof manifest.minAppVersion !== 'string' || !VALID_SEMVER_RE.test(manifest.minAppVersion)) {
    errors.push(`invalid semver minAppVersion "${String(manifest.minAppVersion ?? '')}"`);
  }

  if (
    !Array.isArray(manifest.platforms)
    || manifest.platforms.length === 0
    || !manifest.platforms.every((p) => typeof p === 'string' && VALID_SOURCE_PLATFORMS.has(p))
  ) {
    errors.push('invalid platforms (expected non-empty subset of desktop, android, ios, web)');
  }

  if (kind !== 'unknown') {
    const allowedCaps =
      kind === 'feature'
        ? VALID_FEATURE_CAPABILITIES
        : kind === 'resource'
          ? VALID_RESOURCE_CAPABILITIES
          : VALID_SOURCE_CAPABILITIES;
    if (
      !Array.isArray(manifest.capabilities)
      || manifest.capabilities.length === 0
      || !manifest.capabilities.every((c) => typeof c === 'string' && allowedCaps.has(c))
    ) {
      errors.push(`invalid capabilities for kind="${kind}"`);
    }
  }

  if (!Array.isArray(manifest.domains)) {
    errors.push('domains must be an array');
  } else {
    const badDomains = manifest.domains.filter((d) => typeof d !== 'string' || !isSafeDomainPattern(d));
    if (badDomains.length > 0) {
      errors.push(`invalid/unsafe domain patterns: ${badDomains.join(', ')}`);
    }
    if (kind === 'resource' && manifest.domains.length > 0) {
      errors.push('resource packs must declare domains: []');
    }
    if (
      kind === 'source'
      && manifest.domains.length === 0
      && Array.isArray(manifest.capabilities)
      && manifest.capabilities.some((c) => !OFFLINE_CAPABLE_SOURCE_CAPABILITIES.has(c))
    ) {
      errors.push('network source capabilities require at least one public domain in domains[]');
    }
  }

  if (manifest.assetDomains !== undefined) {
    if (
      !Array.isArray(manifest.assetDomains)
      || !manifest.assetDomains.every((d) => typeof d === 'string' && isSafeDomainPattern(d))
    ) {
      errors.push('invalid assetDomains');
    } else if (kind === 'resource' && manifest.assetDomains.length > 0) {
      errors.push('resource packs must not declare assetDomains');
    }
  }

  if (manifest.urlMatchPatterns !== undefined) {
    if (
      !Array.isArray(manifest.urlMatchPatterns)
      || manifest.urlMatchPatterns.length > 32
      || !manifest.urlMatchPatterns.every((p) => typeof p === 'string' && isValidUrlMatchPattern(p))
    ) {
      errors.push('invalid urlMatchPatterns (public https:// patterns only)');
    } else if (kind === 'resource' && manifest.urlMatchPatterns.length > 0) {
      errors.push('resource packs must not declare urlMatchPatterns');
    }
  }

  if (manifest.auth !== undefined) {
    if (!isPlainObject(manifest.auth)) {
      errors.push('invalid auth object');
    } else if (kind === 'resource' && manifest.auth.type !== 'none') {
      errors.push('resource packs cannot declare authentication');
    } else if (manifest.auth.type === 'webview-cookies') {
      if (typeof manifest.auth.loginUrl !== 'string' || !isSafePublicHttpsUrl(manifest.auth.loginUrl)) {
        errors.push('auth.loginUrl must be a safe public https:// URL');
      }
    } else if (manifest.auth.type !== 'none' && manifest.auth.type !== 'form') {
      errors.push(`unsupported auth.type "${String(manifest.auth.type ?? '')}"`);
    }
  }

  if (manifest.aiHints !== undefined && !validatePluginAiHints(manifest.aiHints)) {
    errors.push('invalid aiHints (exceeds type or length bounds)');
  }

  if (manifest.icon !== undefined) {
    if (
      typeof manifest.icon !== 'string'
      || !isSafeRelativePath(manifest.icon)
      || !VALID_ICON_EXT_RE.test(manifest.icon)
    ) {
      errors.push(`invalid icon path "${String(manifest.icon)}"`);
    }
  }

  if (kind === 'resource') {
    if (manifest.entry !== undefined) {
      errors.push('resource packs must omit "entry"');
    }
    if (!isPlainObject(manifest.resources) || Object.keys(manifest.resources).length === 0) {
      errors.push('resource packs must declare a non-empty "resources" map');
    } else {
      for (const [key, relPath] of Object.entries(manifest.resources)) {
        if (!VALID_RESOURCE_KEYS.has(key)) {
          errors.push(`unsupported resource key "${key}"`);
        } else if (
          typeof relPath !== 'string'
          || !isSafeRelativePath(relPath)
          || !relPath.toLowerCase().endsWith('.json')
        ) {
          errors.push(`resources.${key} must be a safe relative .json path`);
        }
      }
    }
  } else if (kind === 'source' || kind === 'feature') {
    if (typeof manifest.entry !== 'string' || !isSafeRelativePath(manifest.entry)) {
      errors.push(`invalid entry path "${String(manifest.entry ?? '')}"`);
    } else if (!files[manifest.entry]) {
      errors.push(`declared entry file missing: ${manifest.entry}`);
    }
  }

  return { ok: errors.length === 0, kind, errors };
}

function verifyResourcePack(manifest, files) {
  const checks = [];

  // 1. Zero executable/script/active files & omitted entry
  const forbiddenFiles = [];
  for (const filePath of Object.keys(files).sort()) {
    const ext = getLowerExtension(filePath);
    if (FORBIDDEN_RESOURCE_EXTENSIONS.has(ext)) {
      forbiddenFiles.push(filePath);
    }
  }
  const hasEntry = manifest.entry !== undefined;
  if (hasEntry || forbiddenFiles.length > 0) {
    const reasons = [];
    if (hasEntry) reasons.push(`manifest.entry must be omitted (got "${String(manifest.entry)}")`);
    if (forbiddenFiles.length > 0) {
      reasons.push(`forbidden executable/script files detected: ${forbiddenFiles.join(', ')}`);
    }
    checks.push({
      name: 'resource-zero-js',
      passed: false,
      detail: reasons.join('; '),
    });
  } else {
    checks.push({
      name: 'resource-zero-js',
      passed: true,
      detail: `Zero script/executable files across ${Object.keys(files).length} package file(s); entry omitted`,
    });
  }

  // 2. Declared resources exist, parse as JSON, and align with capabilities
  const resources = isPlainObject(manifest.resources) ? manifest.resources : {};
  const parsedResources = {};
  const fileErrors = [];

  const caps = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];
  if (caps.includes('reader-theme') && !resources.theme) {
    fileErrors.push('capability "reader-theme" requires resources.theme');
  }
  if (caps.includes('prompt-templates') && !resources.prompts) {
    fileErrors.push('capability "prompt-templates" requires resources.prompts');
  }
  if (caps.includes('locale-pack') && !resources.locale) {
    fileErrors.push('capability "locale-pack" requires resources.locale');
  }

  for (const [key, relPath] of Object.entries(resources)) {
    if (typeof relPath !== 'string' || !isSafeRelativePath(relPath)) continue;
    const rawBytes = files[relPath];
    if (!rawBytes) {
      fileErrors.push(`missing resources.${key} file "${relPath}"`);
      continue;
    }
    if (rawBytes.byteLength > MAX_RESOURCE_JSON_BYTES) {
      fileErrors.push(`resources.${key} "${relPath}" exceeds 1 MiB JSON limit`);
      continue;
    }
    try {
      const parsed = JSON.parse(strFromU8(rawBytes));
      if (!isPlainObject(parsed)) {
        fileErrors.push(`resources.${key} "${relPath}" must contain a JSON object`);
      } else {
        parsedResources[key] = parsed;
      }
    } catch (err) {
      fileErrors.push(
        `resources.${key} "${relPath}" invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  checks.push({
    name: 'resource-json-files',
    passed: fileErrors.length === 0,
    detail:
      fileErrors.length === 0
        ? `Parsed ${Object.keys(parsedResources).length} declared JSON resource(s): ${Object.keys(parsedResources).join(', ')}`
        : fileErrors.join('; '),
  });

  // 3. Theme CSS color safety
  if (parsedResources.theme) {
    const themeErrors = [];
    const themes = parsedResources.theme.themes;
    if (!Array.isArray(themes) || themes.length === 0 || themes.length > 16) {
      themeErrors.push('theme.json must contain a non-empty "themes" array (max 16)');
    } else {
      const seenIds = new Set();
      for (let i = 0; i < themes.length; i += 1) {
        const theme = themes[i];
        const prefix = `themes[${i}]`;
        if (!isPlainObject(theme)) {
          themeErrors.push(`${prefix} must be an object`);
          continue;
        }
        if (typeof theme.id !== 'string' || !VALID_RESOURCE_ID_RE.test(theme.id)) {
          themeErrors.push(`${prefix}.id is invalid`);
        } else if (seenIds.has(theme.id)) {
          themeErrors.push(`${prefix}.id "${theme.id}" is duplicated`);
        } else {
          seenIds.add(theme.id);
        }
        if (typeof theme.label !== 'string' || !theme.label.trim() || [...theme.label.trim()].length > 80) {
          themeErrors.push(`${prefix}.label must be a non-empty string (<= 80 chars)`);
        }
        if (theme.appearance !== 'light' && theme.appearance !== 'dark') {
          themeErrors.push(`${prefix}.appearance must be "light" or "dark"`);
        }
        for (const field of REQUIRED_THEME_COLOR_FIELDS) {
          if (typeof theme[field] !== 'string' || !isSafeCssColor(theme[field])) {
            themeErrors.push(`${prefix}.${field} unsafe or invalid CSS color: "${String(theme[field] ?? '')}"`);
          }
        }
        for (const [field, val] of Object.entries(theme)) {
          if (NON_COLOR_THEME_FIELDS.has(field) || REQUIRED_THEME_COLOR_FIELDS.includes(field)) continue;
          if (typeof val !== 'string' || !isSafeCssColor(val)) {
            themeErrors.push(`${prefix}.${field} unsafe CSS token value: "${String(val)}"`);
          }
        }
      }
    }
    checks.push({
      name: 'resource-theme-colors',
      passed: themeErrors.length === 0,
      detail:
        themeErrors.length === 0
          ? `Validated ${themes.length} theme(s) with safe CSS colors`
          : themeErrors.join('; '),
    });
  }

  // 4. Prompt template bounds
  if (parsedResources.prompts) {
    const promptErrors = [];
    const templates = parsedResources.prompts.templates;
    if (!Array.isArray(templates) || templates.length === 0 || templates.length > 50) {
      promptErrors.push('prompts.json must contain a non-empty "templates" array (max 50)');
    } else {
      const seenIds = new Set();
      for (let i = 0; i < templates.length; i += 1) {
        const tpl = templates[i];
        const prefix = `templates[${i}]`;
        if (!isPlainObject(tpl)) {
          promptErrors.push(`${prefix} must be an object`);
          continue;
        }
        if (typeof tpl.id !== 'string' || !VALID_RESOURCE_ID_RE.test(tpl.id)) {
          promptErrors.push(`${prefix}.id is invalid`);
        } else if (seenIds.has(tpl.id)) {
          promptErrors.push(`${prefix}.id "${tpl.id}" is duplicated`);
        } else {
          seenIds.add(tpl.id);
        }
        if (typeof tpl.label !== 'string' || !tpl.label.trim() || [...tpl.label.trim()].length > 80) {
          promptErrors.push(`${prefix}.label must be non-empty (<= 80 chars)`);
        }
        if (
          tpl.description !== undefined
          && (typeof tpl.description !== 'string' || [...tpl.description].length > 240)
        ) {
          promptErrors.push(`${prefix}.description must be a string (<= 240 chars)`);
        }
        if (
          typeof tpl.prompt !== 'string'
          || !tpl.prompt.trim()
          || [...tpl.prompt].length > 4_000
        ) {
          promptErrors.push(`${prefix}.prompt must be non-empty (<= 4000 chars)`);
        }
        if (typeof tpl.surface !== 'string' || !VALID_PROMPT_SURFACES.has(tpl.surface)) {
          promptErrors.push(`${prefix}.surface must be one of selection, agent, reader, library, all`);
        }
        if (tpl.tags !== undefined) {
          if (
            !Array.isArray(tpl.tags)
            || tpl.tags.length > 8
            || !tpl.tags.every((t) => typeof t === 'string' && t.trim().length > 0 && [...t.trim()].length <= 32)
          ) {
            promptErrors.push(`${prefix}.tags must be an array of <= 8 short strings (<= 32 chars)`);
          }
        }
      }
    }
    checks.push({
      name: 'resource-prompt-templates',
      passed: promptErrors.length === 0,
      detail:
        promptErrors.length === 0
          ? `Validated ${templates.length} prompt template(s) within bounds`
          : promptErrors.join('; '),
    });
  }

  // 5. Locale bounds
  if (parsedResources.locale) {
    const localeErrors = [];
    const rawLocale = parsedResources.locale;
    let localeMap = null;
    if (typeof rawLocale.locale === 'string' && isPlainObject(rawLocale.messages)) {
      localeMap = { [rawLocale.locale]: rawLocale.messages };
    } else if (isPlainObject(rawLocale.locales)) {
      localeMap = rawLocale.locales;
    } else {
      localeMap = rawLocale;
    }

    const localeEntries = Object.entries(localeMap);
    if (localeEntries.length === 0 || localeEntries.length > 16) {
      localeErrors.push('locale.json must define 1..16 locale maps');
    } else {
      for (const [lang, messages] of localeEntries) {
        if (!VALID_LOCALE_TAG_RE.test(lang)) {
          localeErrors.push(`invalid locale tag "${lang}"`);
          continue;
        }
        if (!isPlainObject(messages)) {
          localeErrors.push(`locale "${lang}" must map keys to strings`);
          continue;
        }
        const entries = Object.entries(messages);
        if (entries.length === 0 || entries.length > 2_000) {
          localeErrors.push(`locale "${lang}" must contain 1..2000 entries`);
          continue;
        }
        for (const [key, val] of entries) {
          if (!VALID_LOCALE_KEY_RE.test(key)) {
            localeErrors.push(`locale "${lang}" invalid key "${key}"`);
            break;
          }
          if (
            typeof val !== 'string'
            || [...val].length > 2_000
            || /<script\b/i.test(val)
            // eslint-disable-next-line no-control-regex
            || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(val)
          ) {
            localeErrors.push(`locale "${lang}" key "${key}" failed string safety/length bounds`);
            break;
          }
        }
      }
    }

    checks.push({
      name: 'resource-locale-bounds',
      passed: localeErrors.length === 0,
      detail:
        localeErrors.length === 0
          ? `Validated ${localeEntries.length} locale table(s) within safety bounds`
          : localeErrors.join('; '),
    });
  }

  return checks;
}

/**
 * In-process VM worker executing authentic Agoric SES `lockdown.umd.min.js`
 * + `WORKER_BOOTSTRAP` from `sandboxRunner.ts`.
 */
function createVmWorkerFactory() {
  return (bootstrapCode) => {
    const hostListeners = new Map();
    const workerListeners = new Map();
    let terminated = false;

    const addTo = (map, type, fn) => {
      if (!map.has(type)) map.set(type, []);
      map.get(type).push(fn);
    };
    const emitTo = (map, type, event) => {
      for (const fn of map.get(type) ?? []) fn(event);
    };

    const rawPostMessage = (data) => {
      if (terminated) return;
      const cloned = structuredClone(data);
      queueMicrotask(() => {
        if (!terminated) emitTo(hostListeners, 'message', { data: cloned });
      });
    };

    const workerNavigator = Object.create({ sendBeacon: () => true });
    const workerSelf = Object.create({
      fetch: () => 'proto-fetch',
      Worker: class {},
      postMessage: rawPostMessage,
      addEventListener: (type, fn) => addTo(workerListeners, type, fn),
      removeEventListener: () => {},
      dispatchEvent: () => true,
      onmessage: null,
      onmessageerror: null,
      close: () => {
        terminated = true;
      },
    });
    Object.assign(workerSelf, {
      fetch: () => 'ambient-fetch',
      XMLHttpRequest: class {},
      WebSocket: class {},
      EventSource: class {},
      importScripts: () => {},
      Worker: class {},
      SharedWorker: class {},
      BroadcastChannel: class {},
      caches: {},
      indexedDB: {},
      navigator: workerNavigator,
      URL,
      URLSearchParams,
      TextEncoder,
      TextDecoder,
      atob,
      btoa,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      AbortController,
      AbortSignal,
      DOMException,
      structuredClone,
      postMessage: rawPostMessage,
      addEventListener: (type, fn) => addTo(workerListeners, type, fn),
      removeEventListener: () => {},
      dispatchEvent: () => true,
      onmessage: null,
      onmessageerror: null,
      close: () => {
        terminated = true;
      },
    });
    workerSelf.self = workerSelf;
    const context = vm.createContext(workerSelf);
    vm.runInContext(bootstrapCode, context);

    return {
      postMessage: (data) => {
        if (terminated) return;
        const cloned = structuredClone(data);
        queueMicrotask(() => {
          if (!terminated) emitTo(workerListeners, 'message', { data: cloned });
        });
      },
      terminate: () => {
        terminated = true;
      },
      addEventListener: (type, fn) => addTo(hostListeners, type, fn),
    };
  };
}

function createVerifierRpc(manifest) {
  const allowedDomains = Array.isArray(manifest.domains) ? manifest.domains : [];
  const kv = new Map();
  return {
    http: {
      fetch: async (req) => {
        const url = typeof req?.url === 'string' ? req.url : '';
        if (allowedDomains.length === 0) {
          throw new Error('domain_not_allowed');
        }
        if (!isSafePublicHttpsUrl(url)) {
          throw new Error('invalid_url');
        }
        return { status: 200, url, headers: {}, bodyText: '{}' };
      },
    },
    auth: {
      getSession: async () => ({ signedIn: false }),
      saveSession: async () => {},
      clearSession: async () => {},
    },
    storage: {
      get: async (key) => kv.get(key) ?? null,
      set: async (key, value) => {
        kv.set(key, value);
      },
      remove: async (key) => {
        kv.delete(key);
      },
    },
    settings: {
      get: async () => null,
      getAll: async () => ({}),
      hasSecret: async () => false,
    },
    log: {
      info: () => {},
      warn: () => {},
      error: () => {},
    },
  };
}

function validateDictionaryLookupSmokeResult(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'lookup result must be a plain object' };
  }
  if (raw.audioUrl !== undefined && (typeof raw.audioUrl !== 'string' || !isSafePublicHttpsUrl(raw.audioUrl))) {
    return { ok: false, error: `unsafe audioUrl: ${String(raw.audioUrl)}` };
  }
  if (raw.sourceUrl !== undefined && (typeof raw.sourceUrl !== 'string' || !isSafePublicHttpsUrl(raw.sourceUrl))) {
    return { ok: false, error: `unsafe sourceUrl: ${String(raw.sourceUrl)}` };
  }
  if (!Array.isArray(raw.meanings)) {
    return { ok: false, error: 'meanings must be an array' };
  }
  let validDefCount = 0;
  for (const meaning of raw.meanings) {
    if (!isPlainObject(meaning) || !Array.isArray(meaning.definitions)) continue;
    for (const def of meaning.definitions) {
      if (isPlainObject(def) && typeof def.definition === 'string' && def.definition.trim().length > 0) {
        validDefCount += 1;
      }
    }
  }
  const hasPhonetic = typeof raw.phonetic === 'string' && raw.phonetic.trim().length > 0;
  if (validDefCount === 0 && !hasPhonetic) {
    return { ok: false, error: 'result must include at least one non-empty definition or phonetic' };
  }
  return { ok: true, validDefCount };
}

async function verifySourcePlugin(manifest, files, options = {}) {
  const checks = [];
  const entryPath = manifest.entry;
  const entryBytes = typeof entryPath === 'string' ? files[entryPath] : null;
  if (!entryBytes) {
    checks.push({
      name: 'source-syntax',
      passed: false,
      detail: `Missing entry file: ${String(entryPath ?? '(unspecified)')}`,
    });
    return checks;
  }
  if (entryBytes.byteLength > MAX_ENTRY_BYTES) {
    checks.push({
      name: 'source-syntax',
      passed: false,
      detail: `Entry file ${entryPath} exceeds 2 MiB limit (${formatByteSize(entryBytes.byteLength)})`,
    });
    return checks;
  }

  let entryCode;
  try {
    entryCode = new TextDecoder('utf-8', { fatal: true }).decode(entryBytes);
  } catch {
    checks.push({
      name: 'source-syntax',
      passed: false,
      detail: `Entry file ${entryPath} is not valid UTF-8`,
    });
    return checks;
  }

  const forbidden = findForbiddenPluginSyntax(entryCode);
  if (forbidden) {
    checks.push({
      name: 'source-syntax',
      passed: false,
      detail: `Forbidden syntax "${forbidden}" detected in ${entryPath} (dynamic import() / import.meta is blocked by sandbox)`,
    });
    return checks;
  }

  try {
    new vm.Script(
      `(function (host, module, exports) {\n"use strict";\n${entryCode}\nreturn module.exports;\n})`,
      { filename: entryPath },
    );
  } catch (err) {
    checks.push({
      name: 'source-syntax',
      passed: false,
      detail: `JavaScript syntax error in ${entryPath}: ${err instanceof Error ? err.message : String(err)}`,
    });
    return checks;
  }

  checks.push({
    name: 'source-syntax',
    passed: true,
    detail: `Parsed ${entryPath} (${formatByteSize(entryBytes.byteLength)}) with zero forbidden syntax`,
  });

  const smokeTimeoutMs = typeof options.timeoutMs === 'number' && options.timeoutMs > 0
    ? options.timeoutMs
    : 5_000;

  let sandbox = null;
  try {
    const sesLockdownSource = getRealSesLockdownSource();
    sandbox = await createPluginSandbox(entryCode, createVerifierRpc(manifest), {
      defaultTimeoutMs: smokeTimeoutMs,
      hangProbeMs: 1_000,
      createWorker: createVmWorkerFactory(),
      sesLockdownSource,
    });

    const sesOk =
      sandbox.isolation.sesLockedDown === true
      && sandbox.isolation.compartmentIsolated === true
      && !Object.isFrozen(Object.prototype);

    checks.push({
      name: 'source-ses-sandbox',
      passed: sesOk,
      detail: sesOk
        ? `Booted inside Agoric SES Compartment (sesLockedDown=true, compartmentIsolated=true, ${sandbox.methods.size} exported method(s))`
        : `SES isolation incomplete (sesLockedDown=${sandbox.isolation.sesLockedDown}, compartmentIsolated=${sandbox.isolation.compartmentIsolated})`,
    });

    if (!sesOk) return checks;

    // Capability -> required methods check
    const caps = Array.isArray(manifest.capabilities) ? manifest.capabilities : [];
    const missingCaps = [];
    const matchedMethods = [];
    for (const cap of caps) {
      const candidates = CAPABILITY_METHOD_REQUIREMENTS[cap];
      if (!candidates) continue;
      const found = candidates.find((name) => sandbox.hasMethod(name));
      if (!found) {
        missingCaps.push(`${cap} requires ${candidates.join(' or ')}()`);
      } else {
        matchedMethods.push(`${cap} -> ${found}()`);
      }
    }

    checks.push({
      name: 'source-capability-methods',
      passed: missingCaps.length === 0,
      detail:
        missingCaps.length === 0
          ? matchedMethods.join(', ')
          : `Missing exported methods: ${missingCaps.join('; ')}`,
    });

    // Live smoke test: declarative-ui
    if (caps.includes('declarative-ui') && sandbox.hasMethod('renderCard')) {
      try {
        const raw = await sandbox.call(
          'renderCard',
          {
            surface: 'reader-selection',
            text: 'microkernel',
            query: 'microkernel',
            bookTitle: 'Plip Verifier Smoke Book',
            chapterTitle: 'Chapter 1',
            locale: 'zh-CN',
          },
          smokeTimeoutMs,
        );
        if (!isPlainObject(raw)) {
          checks.push({
            name: 'source-smoke-declarative-ui',
            passed: false,
            detail: 'renderCard() must return an object containing { spec }',
          });
        } else {
          const parsedSpec = parsePlipUiSpec(raw.spec);
          if (!parsedSpec.ok) {
            checks.push({
              name: 'source-smoke-declarative-ui',
              passed: false,
              detail: `renderCard() returned invalid PlipUiSpec (${parsedSpec.reason}): ${parsedSpec.error}`,
            });
          } else {
            const normalized = normalizeDeclarativeCardResult(raw);
            checks.push({
              name: 'source-smoke-declarative-ui',
              passed: true,
              detail: `renderCard() passed PlipUiSpec v${normalized.spec.version} validation (root=${normalized.spec.root.type})`,
            });
          }
        }
      } catch (err) {
        checks.push({
          name: 'source-smoke-declarative-ui',
          passed: false,
          detail: `renderCard() smoke call failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    // Live smoke test: knowledge-source
    if (caps.includes('knowledge-source') && sandbox.hasMethod('searchKnowledge')) {
      try {
        const raw = await sandbox.call(
          'searchKnowledge',
          {
            query: 'microkernel',
            bookTitle: 'Plip Verifier Smoke Book',
            limit: 5,
            locale: 'zh-CN',
          },
          smokeTimeoutMs,
        );
        if (!isPlainObject(raw) || !Array.isArray(raw.items)) {
          checks.push({
            name: 'source-smoke-knowledge-source',
            passed: false,
            detail: 'searchKnowledge() must return { items: [...] }',
          });
        } else {
          const unsafeItemUrl = raw.items.find(
            (item) =>
              isPlainObject(item)
              && typeof item.url === 'string'
              && item.url.trim().length > 0
              && !isSafePublicHttpsUrl(item.url),
          );
          if (unsafeItemUrl) {
            checks.push({
              name: 'source-smoke-knowledge-source',
              passed: false,
              detail: `searchKnowledge() returned unsafe item URL: "${String(unsafeItemUrl.url)}"`,
            });
          } else {
            const normalized = normalizeExternalKnowledgeResult(raw, 5);
            checks.push({
              name: 'source-smoke-knowledge-source',
              passed: true,
              detail: `searchKnowledge() passed host-boundary normalization (${normalized.items.length} item(s))`,
            });
          }
        }
      } catch (err) {
        checks.push({
          name: 'source-smoke-knowledge-source',
          passed: false,
          detail: `searchKnowledge() smoke call failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    // Live smoke test: dictionary-lookup
    if (caps.includes('dictionary-lookup')) {
      const lookupMethod = sandbox.hasMethod('lookupWord')
        ? 'lookupWord'
        : sandbox.hasMethod('lookup')
          ? 'lookup'
          : null;
      if (lookupMethod) {
        try {
          const raw = await sandbox.call(
            lookupMethod,
            {
              term: 'microkernel',
              sourceLanguage: 'en',
              targetLanguage: 'zh-CN',
            },
            smokeTimeoutMs,
          );
          const validated = validateDictionaryLookupSmokeResult(raw);
          checks.push({
            name: 'source-smoke-dictionary-lookup',
            passed: validated.ok,
            detail: validated.ok
              ? `${lookupMethod}() returned valid DictionaryLookupResult (${validated.validDefCount} definition(s))`
              : `${lookupMethod}() returned invalid DictionaryLookupResult: ${validated.error}`,
          });
        } catch (err) {
          checks.push({
            name: 'source-smoke-dictionary-lookup',
            passed: false,
            detail: `${lookupMethod}() smoke call failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      }
    }
  } catch (err) {
    checks.push({
      name: 'source-ses-sandbox',
      passed: false,
      detail: `SES sandbox boot failed: ${err instanceof Error ? err.message : String(err)}`,
    });
  } finally {
    if (sandbox) {
      sandbox.dispose();
    }
  }

  return checks;
}

function verifyFeaturePlugin(manifest, files) {
  const checks = [];
  const entryPath = manifest.entry;
  const entryBytes = typeof entryPath === 'string' ? files[entryPath] : null;
  if (!entryBytes) {
    checks.push({
      name: 'feature-syntax',
      passed: false,
      detail: `Missing entry file: ${String(entryPath ?? '(unspecified)')}`,
    });
    return checks;
  }
  if (entryBytes.byteLength > MAX_ENTRY_BYTES) {
    checks.push({
      name: 'feature-syntax',
      passed: false,
      detail: `Entry file ${entryPath} exceeds 2 MiB limit (${formatByteSize(entryBytes.byteLength)})`,
    });
    return checks;
  }

  let entryCode;
  try {
    entryCode = new TextDecoder('utf-8', { fatal: true }).decode(entryBytes);
  } catch {
    checks.push({
      name: 'feature-syntax',
      passed: false,
      detail: `Entry file ${entryPath} is not valid UTF-8`,
    });
    return checks;
  }

  const forbidden = findForbiddenPluginSyntax(entryCode);
  if (forbidden) {
    checks.push({
      name: 'feature-syntax',
      passed: false,
      detail: `Forbidden syntax "${forbidden}" detected in ${entryPath}`,
    });
  } else {
    try {
      new vm.Script(
        `(function (require, module, exports) {\n${entryCode}\n})`,
        { filename: entryPath },
      );
      checks.push({
        name: 'feature-syntax',
        passed: true,
        detail: `Parsed ${entryPath} (${formatByteSize(entryBytes.byteLength)}) with zero forbidden syntax`,
      });
    } catch (err) {
      checks.push({
        name: 'feature-syntax',
        passed: false,
        detail: `JavaScript syntax error in ${entryPath}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  const hasDevJsx = /\bjsxDEV\b|react\/jsx-dev-runtime/.test(entryCode);
  checks.push({
    name: 'feature-jsx-runtime',
    passed: !hasDevJsx,
    detail: hasDevJsx
      ? `Bundle ${entryPath} contains dev-only JSX runtime references (jsxDEV / react/jsx-dev-runtime)`
      : 'Production JSX runtime clean (no jsxDEV or react/jsx-dev-runtime references)',
  });

  return checks;
}

export async function verifyPluginPackage(targetPath, options = {}) {
  const checks = [];
  const loaded = loadPackageTarget(targetPath);

  if (!loaded.ok) {
    checks.push({
      name: 'package-hygiene',
      passed: false,
      detail: loaded.errors.join('; '),
    });
    return {
      ok: false,
      kind: 'unknown',
      pluginId: null,
      version: null,
      checks,
    };
  }

  const fileCount = Object.keys(loaded.files).length;
  if (!loaded.files['manifest.json']) {
    checks.push({
      name: 'package-hygiene',
      passed: false,
      detail: 'Missing required manifest.json at package root',
    });
    return {
      ok: false,
      kind: 'unknown',
      pluginId: null,
      version: null,
      checks,
    };
  }

  checks.push({
    name: 'package-hygiene',
    passed: true,
    detail: `${fileCount} file(s), ${formatByteSize(loaded.totalBytes)} unpacked (${loaded.sourceType})`,
  });

  let manifest;
  try {
    manifest = JSON.parse(strFromU8(loaded.files['manifest.json']));
  } catch (err) {
    checks.push({
      name: 'manifest-validation',
      passed: false,
      detail: `manifest.json is invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
    });
    return {
      ok: false,
      kind: 'unknown',
      pluginId: null,
      version: null,
      checks,
    };
  }

  const pluginId = typeof manifest?.id === 'string' && manifest.id.trim() ? manifest.id.trim() : null;
  const version = typeof manifest?.version === 'string' && manifest.version.trim() ? manifest.version.trim() : null;

  checks.push(checkSvgAndIcons(loaded.files, manifest));

  const manifestValidation = validateManifestContract(manifest, loaded.files);
  checks.push({
    name: 'manifest-validation',
    passed: manifestValidation.ok,
    detail: manifestValidation.ok
      ? `Valid ${manifestValidation.kind} manifest (${pluginId}@${version}, capabilities: ${manifest.capabilities.join(', ')})`
      : manifestValidation.errors.join('; '),
  });

  const kind = manifestValidation.kind;
  if (kind === 'resource') {
    checks.push(...verifyResourcePack(manifest, loaded.files));
  } else if (kind === 'source') {
    checks.push(...(await verifySourcePlugin(manifest, loaded.files, options)));
  } else if (kind === 'feature') {
    checks.push(...verifyFeaturePlugin(manifest, loaded.files));
  }

  return {
    ok: checks.every((check) => check.passed),
    kind,
    pluginId,
    version,
    checks,
  };
}

export function formatVerificationReport(result) {
  const passedCount = result.checks.filter((c) => c.passed).length;
  const totalCount = result.checks.length;
  const headerId = result.pluginId
    ? `${result.pluginId}${result.version ? `@${result.version}` : ''}`
    : '(unknown)';
  const statusLabel = result.ok ? 'PASS' : 'FAIL';

  const nameWidth = Math.max(
    'Check'.length,
    ...result.checks.map((c) => c.name.length),
  );

  const lines = [
    'Plip Plugin Verification Report',
    `Plugin: ${headerId} (kind: ${result.kind})`,
    `Status: ${statusLabel} (${passedCount}/${totalCount} checks passed)`,
    '',
    `${'Result'.padEnd(6)} | ${'Check'.padEnd(nameWidth)} | Detail`,
    `${'-'.repeat(6)}-+-${'-'.repeat(nameWidth)}-+--------------------------------------------------`,
  ];

  for (const check of result.checks) {
    const tag = check.passed ? 'PASS' : 'FAIL';
    lines.push(`${tag.padEnd(6)} | ${check.name.padEnd(nameWidth)} | ${check.detail}`);
  }

  return lines.join('\n');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const target = args.find((arg) => !arg.startsWith('-'));

  if (!target) {
    console.error(
      'Usage: node --import ./scripts/ts-resolve-register.mjs scripts/verify-plugin.mjs <path-to-plugin-dir-or-plipx> [--json]',
    );
    process.exit(1);
  }

  verifyPluginPackage(target)
    .then((result) => {
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatVerificationReport(result));
      }
      process.exit(result.ok ? 0 : 1);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.stack || err.message : String(err));
      process.exit(1);
    });
}
