#!/usr/bin/env node
/**
 * Generate a validated `registry.json` index from a directory of `.plipx` archives.
 *
 * Usage:
 *   node --import ./scripts/ts-resolve-register.mjs scripts/build-plugin-registry.mjs \
 *     <packages-dir> <public-https-base-url> [registry-name]
 *
 * Example:
 *   node --import ./scripts/ts-resolve-register.mjs scripts/build-plugin-registry.mjs \
 *     packages/plugins https://example.com/plip-plugins "Community Sources"
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { strFromU8, unzipSync } from 'fflate';
import { validateSourceManifest } from '../src/core/plugins/sourceProtocol.ts';
import { normalizePublicHttpsUrl, parsePluginRegistryIndex } from '../src/core/plugins/pluginRegistry.ts';

export function buildPluginRegistry(
  packagesDir,
  baseUrl,
  registryName = 'Plip Plugin Source',
  options = {},
) {
  const normalizedBase = normalizePublicHttpsUrl(baseUrl);
  if (!normalizedBase) {
    throw new Error(`Base URL must be a public https:// URL: ${baseUrl}`);
  }
  const baseWithSlash = normalizedBase.endsWith('/') ? normalizedBase : `${normalizedBase}/`;
  const absDir = resolve(packagesDir);
  const files = readdirSync(absDir)
    .filter((name) => name.endsWith('.plipx'))
    .sort();

  const rawEntries = [];
  for (const fileName of files) {
    const bytes = new Uint8Array(readFileSync(join(absDir, fileName)));
    const unpacked = unzipSync(bytes);
    const manifestBytes = unpacked['manifest.json'];
    if (!manifestBytes) {
      throw new Error(`Archive ${fileName} is missing manifest.json`);
    }
    const manifestRaw = JSON.parse(strFromU8(manifestBytes));
    const validated = validateSourceManifest(manifestRaw);
    if (!validated.ok) {
      throw new Error(`Archive ${fileName} has invalid manifest.json: ${validated.error}`);
    }
    const { manifest } = validated;
    const sha256 = createHash('sha256').update(bytes).digest('hex');

    let locales;
    if (manifest.locales) {
      locales = {};
      for (const [lang, entries] of Object.entries(manifest.locales)) {
        const entry = {};
        if (entries.name) entry.name = entries.name;
        if (entries.description) entry.description = entries.description;
        if (Object.keys(entry).length > 0) locales[lang] = entry;
      }
      if (Object.keys(locales).length === 0) locales = undefined;
    }

    const defaultDescription =
      locales?.en?.description ?? Object.values(locales ?? {}).find((l) => l.description)?.description;

    rawEntries.push({
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      minAppVersion: manifest.minAppVersion,
      ...(defaultDescription ? { description: defaultDescription } : {}),
      capabilities: manifest.capabilities,
      platforms: manifest.platforms,
      downloadUrl: new URL(encodeURIComponent(fileName), baseWithSlash).href,
      sha256,
      sizeBytes: bytes.byteLength,
      ...(locales ? { locales } : {}),
    });
  }

  const registryDescription =
    typeof options.description === 'string' && options.description.trim()
      ? options.description.trim()
      : undefined;

  const parsed = parsePluginRegistryIndex({
    schemaVersion: 1,
    name: registryName,
    ...(registryDescription ? { description: registryDescription } : {}),
    updatedAt: new Date().toISOString(),
    plugins: rawEntries,
  });
  if (!parsed.ok) {
    throw new Error(`Generated registry failed validation: ${parsed.error}`);
  }
  writeFileSync(join(absDir, 'registry.json'), `${JSON.stringify(parsed.index, null, 2)}\n`, 'utf8');
  return parsed.index;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [, , packagesDir, baseUrl, registryName] = process.argv;
  if (!packagesDir || !baseUrl) {
    console.error(
      'Usage: node --import ./scripts/ts-resolve-register.mjs scripts/build-plugin-registry.mjs <packages-dir> <public-https-base-url> [registry-name]',
    );
    process.exit(1);
  }
  const index = buildPluginRegistry(packagesDir, baseUrl, registryName);
  console.log(`Built registry.json (${index.plugins.length} plugins) in ${resolve(packagesDir)}`);
}
