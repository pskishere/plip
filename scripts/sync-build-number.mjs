#!/usr/bin/env node
/**
 * Single source of truth for Plip's unified release build number across all platforms.
 *
 * All platforms share one monotonically-increasing build integer `N` (matching iOS
 * TestFlight `CFBundleVersion`, e.g. `122`):
 *   - macOS / Windows updater & bundleVersion : `N` (`1.0.2+build.122`)
 *   - iOS TestFlight / App Store              : `N` (`1.0.2 (122)`)
 *   - macOS App Store                         : `N` (`1.0.2 (122)`)
 *   - Android `versionCode`                   : `1_000_000 + N` (`1000122`, preserves
 *     monotonic upgrades above earlier `10000xx` APKs while encoding `N`)
 *   - Built-in feature plugins (`plip.ai`, `plip.notes`) : `<major>.<minor>.N` (`1.0.122`)
 *
 * Usage:
 *   node scripts/sync-build-number.mjs --print   # print current unified build number
 *   node scripts/sync-build-number.mjs --bump    # increment unified build number by 1
 *   node scripts/sync-build-number.mjs 122       # set unified build number to 122
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ANDROID_VERSION_CODE_OFFSET = 1_000_000;
const VALID_BUILD = /^[1-9]\d{0,5}$/;

export function parseUnifiedBuild(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!VALID_BUILD.test(trimmed)) {
    throw new Error(`Invalid unified build number "${raw}": expected positive integer (1..999999).`);
  }
  return Number(trimmed);
}

export function androidVersionCodeFor(build) {
  const n = parseUnifiedBuild(build);
  return ANDROID_VERSION_CODE_OFFSET + n;
}

export function pluginVersionFor(appVersion, build) {
  const n = parseUnifiedBuild(build);
  const match = /^(\d+)\.(\d+)\.\d+/.exec(String(appVersion ?? '').trim());
  if (!match) {
    throw new Error(`Invalid app version "${appVersion}": expected semver x.y.z`);
  }
  return `${match[1]}.${match[2]}.${n}`;
}

export function readUnifiedBuild(rootDir = fileURLToPath(new URL('..', import.meta.url))) {
  const tauriConf = JSON.parse(readFileSync(join(rootDir, 'src-tauri/tauri.conf.json'), 'utf8'));
  return parseUnifiedBuild(tauriConf?.bundle?.iOS?.bundleVersion);
}

export function replaceIosPlistBundleVersion(plistContent, build) {
  const n = String(parseUnifiedBuild(build));
  const pattern = /(<key>CFBundleVersion<\/key>\s*<string>)([^<]*)(<\/string>)/;
  if (!pattern.test(plistContent)) {
    throw new Error('Could not locate CFBundleVersion in Info.plist');
  }
  return plistContent.replace(pattern, `$1${n}$3`);
}

export function replaceFallbackPluginVersions(tsContent, pluginVersion) {
  const pattern = /(const FALLBACK_DEFAULT_FEATURE_PLUGIN_VERSIONS:[\s\S]*?Object\.freeze\(\{)([\s\S]*?)(\}\);)/;
  const match = pattern.exec(tsContent);
  if (!match) {
    throw new Error('Could not locate FALLBACK_DEFAULT_FEATURE_PLUGIN_VERSIONS in featurePluginRuntime.ts');
  }
  const updatedBody = match[2].replace(/(\[[A-Z_]+_FEATURE_PLUGIN_ID\]:\s*)'[^']+'/g, `$1'${pluginVersion}'`);
  if (updatedBody === match[2] && !match[2].includes(`'${pluginVersion}'`)) {
    throw new Error('Could not update plugin version entries inside FALLBACK_DEFAULT_FEATURE_PLUGIN_VERSIONS');
  }
  return tsContent.replace(pattern, `$1${updatedBody}$3`);
}

function updateJsonFile(filePath, mutator) {
  const original = readFileSync(filePath, 'utf8');
  const data = JSON.parse(original);
  mutator(data);
  const trailingNewline = original.endsWith('\n') ? '\n' : '';
  writeFileSync(filePath, JSON.stringify(data, null, 2) + trailingNewline);
}

export function syncUnifiedBuild(build, rootDir = fileURLToPath(new URL('..', import.meta.url))) {
  const n = parseUnifiedBuild(build);
  const buildStr = String(n);
  const androidCode = androidVersionCodeFor(n);
  let appVersion = '1.0.0';

  updateJsonFile(join(rootDir, 'src-tauri/tauri.conf.json'), (conf) => {
    appVersion = conf.version;
    conf.bundle ??= {};
    conf.bundle.iOS ??= {};
    conf.bundle.iOS.bundleVersion = buildStr;
    conf.bundle.macOS ??= {};
    conf.bundle.macOS.bundleVersion = buildStr;
  });

  const pluginVersion = pluginVersionFor(appVersion, n);

  updateJsonFile(join(rootDir, 'src-tauri/tauri.app-store.conf.json'), (conf) => {
    conf.bundle ??= {};
    conf.bundle.iOS ??= {};
    conf.bundle.iOS.bundleVersion = buildStr;
    conf.bundle.macOS ??= {};
    conf.bundle.macOS.bundleVersion = buildStr;
  });

  updateJsonFile(join(rootDir, 'src-tauri/tauri.android.conf.json'), (conf) => {
    conf.bundle ??= {};
    conf.bundle.android ??= {};
    conf.bundle.android.versionCode = androidCode;
  });

  updateJsonFile(join(rootDir, 'src-tauri/tauri.android.eink.conf.json'), (conf) => {
    conf.bundle ??= {};
    conf.bundle.android ??= {};
    conf.bundle.android.versionCode = androidCode;
  });

  const plistPath = join(rootDir, 'src-tauri/gen/apple/plip_iOS/Info.plist');
  const updatedPlist = replaceIosPlistBundleVersion(readFileSync(plistPath, 'utf8'), n);
  writeFileSync(plistPath, updatedPlist);

  const pluginsRoot = join(rootDir, 'src/plugins');
  if (existsSync(pluginsRoot)) {
    for (const name of readdirSync(pluginsRoot).sort()) {
      const manifestPath = join(pluginsRoot, name, 'source-package', 'manifest.json');
      if (existsSync(manifestPath) && statSync(manifestPath).isFile()) {
        updateJsonFile(manifestPath, (manifest) => {
          manifest.version = pluginVersion;
        });
      }
    }
  }

  const runtimePath = join(rootDir, 'src/lib/native/featurePluginRuntime.ts');
  if (existsSync(runtimePath)) {
    const updatedRuntime = replaceFallbackPluginVersions(readFileSync(runtimePath, 'utf8'), pluginVersion);
    writeFileSync(runtimePath, updatedRuntime);
  }

  return { build: n, androidVersionCode: androidCode, pluginVersion };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const arg = process.argv[2];
  if (!arg || arg === '--print') {
    process.stdout.write(`${readUnifiedBuild()}\n`);
  } else if (arg === '--bump') {
    const next = readUnifiedBuild() + 1;
    const result = syncUnifiedBuild(next);
    console.log(`Synced unified build -> ${result.build} (Android versionCode ${result.androidVersionCode}, plugins ${result.pluginVersion})`);
  } else {
    const result = syncUnifiedBuild(arg);
    console.log(`Synced unified build -> ${result.build} (Android versionCode ${result.androidVersionCode}, plugins ${result.pluginVersion})`);
  }
}
