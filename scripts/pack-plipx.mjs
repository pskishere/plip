#!/usr/bin/env node
/**
 * Package a `.plipx` source plugin directory into a validated ZIP archive.
 *
 * Usage:
 *   node --import ./scripts/ts-resolve-register.mjs scripts/pack-plipx.mjs <source-dir> [out-dir]
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { zipSync } from 'fflate';
import { validateSourceManifest } from '../src/core/plugins/sourceProtocol.ts';

function collectFiles(rootDir, currentDir = rootDir, entries = {}) {
  for (const name of readdirSync(currentDir)) {
    if (name.startsWith('.') || name.endsWith('.test.mjs')) continue;
    const full = join(currentDir, name);
    const info = statSync(full);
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
  const files = collectFiles(absSource);
  if (!files[manifest.entry]) {
    throw new Error(`Missing declared entry file: ${manifest.entry}`);
  }
  const archiveBytes = zipSync(files, { level: 6 });
  const sha256 = createHash('sha256').update(archiveBytes).digest('hex');
  const fileName = `${manifest.id}-${manifest.version}.plipx`;
  if (outDir) {
    const absOut = resolve(outDir);
    mkdirSync(absOut, { recursive: true });
    writeFileSync(join(absOut, fileName), archiveBytes);
  }
  return { manifest, fileName, bytes: archiveBytes, sha256, fileCount: Object.keys(files).length };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [, , sourceDir, outDir = 'packages/plugins'] = process.argv;
  if (!sourceDir) {
    console.error('Usage: node --import ./scripts/ts-resolve-register.mjs scripts/pack-plipx.mjs <source-dir> [out-dir]');
    process.exit(1);
  }
  const res = packPluginDirectory(sourceDir, outDir);
  console.log(`Packed ${res.fileName} (${res.bytes.byteLength} bytes, ${res.fileCount} files, sha256=${res.sha256})`);
}
