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
import { pathToFileURL } from 'node:url';
import { strFromU8, unzipSync } from 'fflate';
import { validateSourceManifest } from '../src/core/plugins/sourceProtocol.ts';
import {
  encodePluginIconDataUrl,
  normalizePublicHttpsUrl,
  parsePluginRegistryIndex,
} from '../src/core/plugins/pluginRegistry.ts';
import {
  loadEd25519SigningKey,
  signPluginPackage,
  verifyPluginSignature,
} from './plugin-signing.mjs';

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
  const signKeyInput =
    options.signKey
    || process.env.PLIP_PLUGIN_SIGNING_KEY
    || process.env.PLIP_PLUGIN_SIGNING_KEY_FILE
    || '';
  const signingKey = signKeyInput
    ? loadEd25519SigningKey(signKeyInput, options.keyId || process.env.PLIP_PLUGIN_SIGNING_KEY_ID)
    : null;
  const absDir = resolve(packagesDir);
  const files = readdirSync(absDir)
    .filter((name) => name.endsWith('.plipx'))
    .sort();

  const rawEntries = [];
  const seenIdVersions = new Set();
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
    if (!unpacked[manifest.entry]) {
      throw new Error(`Archive ${fileName} is missing declared entry file: ${manifest.entry}`);
    }
    const idVersionKey = `${manifest.id}@${manifest.version}`;
    if (seenIdVersions.has(idVersionKey)) {
      throw new Error(`Duplicate plugin archive for ${idVersionKey} (${fileName})`);
    }
    seenIdVersions.add(idVersionKey);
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

    let icon;
    if (manifest.icon) {
      const iconBytes = unpacked[manifest.icon];
      if (!iconBytes) {
        throw new Error(`Archive ${fileName} is missing declared icon file: ${manifest.icon}`);
      }
      icon = encodePluginIconDataUrl(manifest.icon, iconBytes);
      if (!icon) {
        throw new Error(`Archive ${fileName} has invalid or unsafe icon file: ${manifest.icon}`);
      }
    }

    let signature;
    if (signingKey) {
      signature = signPluginPackage({
        id: manifest.id,
        version: manifest.version,
        sha256,
        privateKey: signingKey.privateKey,
        keyId: signingKey.keyId,
      });
      if (
        !verifyPluginSignature({
          id: manifest.id,
          version: manifest.version,
          sha256,
          signature,
          publicKeyBase64: signingKey.publicKeyBase64,
        })
      ) {
        throw new Error(`Self-verification failed for Ed25519 signature of ${manifest.id}@${manifest.version}`);
      }
    }

    rawEntries.push({
      id: manifest.id,
      name: manifest.name,
      ...(manifest.kind ? { kind: manifest.kind } : {}),
      version: manifest.version,
      minAppVersion: manifest.minAppVersion,
      ...(defaultDescription ? { description: defaultDescription } : {}),
      capabilities: manifest.capabilities,
      platforms: manifest.platforms,
      downloadUrl: new URL(encodeURIComponent(fileName), baseWithSlash).href,
      sha256,
      ...(signature ? { signature } : {}),
      sizeBytes: bytes.byteLength,
      ...(icon ? { icon } : {}),
      ...(locales ? { locales } : {}),
    });
  }

  const registryDescription =
    typeof options.description === 'string' && options.description.trim()
      ? options.description.trim()
      : undefined;

  for (const entry of rawEntries) {
    const singleCheck = parsePluginRegistryIndex({
      schemaVersion: 1,
      name: registryName,
      plugins: [entry],
    });
    if (!singleCheck.ok || singleCheck.index.plugins.length !== 1) {
      throw new Error(`Generated registry entry failed validation for ${entry.id}@${entry.version}`);
    }
  }

  const parsed = parsePluginRegistryIndex({
    schemaVersion: 1,
    name: registryName,
    ...(registryDescription ? { description: registryDescription } : {}),
    updatedAt: new Date().toISOString(),
    ...(signingKey ? { publicKeys: { [signingKey.keyId]: signingKey.publicKeyBase64 } } : {}),
    plugins: rawEntries,
  });
  if (!parsed.ok) {
    throw new Error(`Generated registry failed validation: ${parsed.error}`);
  }
  const expectedUniqueIds = new Set(rawEntries.map((entry) => entry.id)).size;
  if (parsed.index.plugins.length !== expectedUniqueIds) {
    throw new Error(
      `Generated registry dropped invalid entries (${parsed.index.plugins.length}/${expectedUniqueIds} kept)`,
    );
  }
  writeFileSync(join(absDir, 'registry.json'), `${JSON.stringify(parsed.index, null, 2)}\n`, 'utf8');
  return parsed.index;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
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
