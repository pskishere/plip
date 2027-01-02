#!/usr/bin/env node
/**
 * Package a `.plipx` source plugin directory into a validated ZIP archive.
 *
 * Usage:
 *   node --import ./scripts/ts-resolve-register.mjs scripts/pack-plipx.mjs <source-dir> [out-dir]
 */
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { zipSync } from 'fflate';
import { validateSourceManifest } from '../src/core/plugins/sourceProtocol.ts';
import { findForbiddenPluginSyntax } from '../src/core/plugins/sandboxRunner.ts';
import { encodePluginIconDataUrl } from '../src/core/plugins/pluginRegistry.ts';

// Mirrors Rust host limits in `src-tauri/src/plugin_host.rs`.
const MAX_ARCHIVE_BYTES = 8 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 16 * 1024 * 1024;
const MAX_FILE_COUNT = 128;
const MAX_ENTRY_BYTES = 2 * 1024 * 1024;
// Use local wall-clock 2025-01-01 00:00:00 because fflate encodes DOS ZIP timestamps
// using Date#getFullYear/getHours (local time). An ISO `...Z` Date produces different
// DOS hours and SHA-256 hashes across timezones (e.g. UTC on CI vs UTC+8 on macOS).
const FIXED_ARCHIVE_MTIME = new Date(2025, 0, 1, 0, 0, 0);

function collectFiles(rootDir, currentDir = rootDir, entries = {}) {
  for (const name of readdirSync(currentDir).sort()) {
    if (name.startsWith('.') || name.endsWith('.test.mjs')) continue;
    const full = join(currentDir, name);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      collectFiles(rootDir, full, entries);
    } else if (info.isFile()) {
      const rel = relative(rootDir, full).replaceAll('\\', '/');
      entries[rel] = new Uint8Array(readFileSync(full));
    }
  }
  return entries;
}

export function packPluginDirectory(sourceDir, outDir) {
  const absSource = resolve(sourceDir);
  const manifestRaw = JSON.parse(readFileSync(join(absSource, 'manifest.json'), 'utf8'));
  const validated = validateSourceManifest(manifestRaw);
  if (!validated.ok) {
    throw new Error(`Invalid manifest.json: ${validated.error}`);
  }
  const { manifest } = validated;
  const collected = collectFiles(absSource);
  const sortedNames = Object.keys(collected).sort();
  if (sortedNames.length > MAX_FILE_COUNT) {
    throw new Error(`Too many files in plugin package: ${sortedNames.length} (max ${MAX_FILE_COUNT})`);
  }

  const files = {};
  let totalUnpackedBytes = 0;
  for (const name of sortedNames) {
    const bytes = collected[name];
    totalUnpackedBytes += bytes.byteLength;
    if (totalUnpackedBytes > MAX_UNPACKED_BYTES) {
      throw new Error(`Unpacked plugin exceeds max size (${MAX_UNPACKED_BYTES} bytes)`);
    }
    files[name] = bytes;
  }

  const entryBytes = files[manifest.entry];
  if (!entryBytes) {
    throw new Error(`Missing declared entry file: ${manifest.entry}`);
  }
  if (entryBytes.byteLength > MAX_ENTRY_BYTES) {
    throw new Error(`Entry file ${manifest.entry} exceeds max size (${MAX_ENTRY_BYTES} bytes)`);
  }
  const entrySource = Buffer.from(entryBytes).toString('utf8');
  try {
    new vm.Script(entrySource, { filename: manifest.entry });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Entry file ${manifest.entry} contains invalid JavaScript: ${message}`);
  }
  if (findForbiddenPluginSyntax(entrySource)) {
    throw new Error(
      `Entry file ${manifest.entry} uses import() / import.meta, which the plugin sandbox rejects`,
    );
  }
  if (manifest.icon) {
    const iconBytes = files[manifest.icon];
    if (!iconBytes) {
      throw new Error(`Missing declared icon file: ${manifest.icon}`);
    }
    if (!encodePluginIconDataUrl(manifest.icon, iconBytes)) {
      throw new Error(`Icon file ${manifest.icon} is invalid, unsafe, or exceeds max size`);
    }
  }

  const archiveBytes = zipSync(files, { level: 6, mtime: FIXED_ARCHIVE_MTIME });
  if (archiveBytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error(`Packed archive exceeds max size (${MAX_ARCHIVE_BYTES} bytes)`);
  }
  const sha256 = createHash('sha256').update(archiveBytes).digest('hex');
  const fileName = `${manifest.id}-${manifest.version}.plipx`;
  if (outDir) {
    const absOut = resolve(outDir);
    mkdirSync(absOut, { recursive: true });
    writeFileSync(join(absOut, fileName), archiveBytes);
  }
  return { manifest, fileName, bytes: archiveBytes, sha256, fileCount: sortedNames.length };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const [, , sourceDir, outDir = 'packages/plugins'] = process.argv;
  if (!sourceDir) {
    console.error('Usage: node --import ./scripts/ts-resolve-register.mjs scripts/pack-plipx.mjs <source-dir> [out-dir]');
    process.exit(1);
  }
  const res = packPluginDirectory(sourceDir, outDir);
  console.log(`Packed ${res.fileName} (${res.bytes.byteLength} bytes, ${res.fileCount} files, sha256=${res.sha256})`);
}
