import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readUnifiedBuild } from './sync-build-number.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));
const localBuild = process.argv[2] === '--local';
const args = process.argv.slice(localBuild ? 3 : 2);
const env = { ...process.env };

const localTargets = {
  darwin: ['app'],
  linux: ['deb', 'appimage'],
  win32: ['nsis'],
};
const localConfig = { bundle: { targets: localTargets[process.platform], createUpdaterArtifacts: false } };
const releaseBuild = env.PLIP_UPDATE_BUILD || (localBuild ? undefined : String(readUnifiedBuild(root)));
if (releaseBuild && !/^[1-9]\d{0,8}$/.test(releaseBuild)) {
  throw new Error('PLIP_UPDATE_BUILD must be a positive build number of up to nine digits.');
}
if (releaseBuild) env.PLIP_UPDATE_BUILD = releaseBuild;
const macReleaseConfig = releaseBuild && process.platform === 'darwin'
  ? { bundle: { macOS: { bundleVersion: releaseBuild } } }
  : null;
const config = localBuild ? localConfig : macReleaseConfig;
const buildArgs = config ? ['--config', JSON.stringify(config), ...args] : args;

if (process.platform === 'win32' && !args.includes('--no-bundle')) {
  const targetArg = args.findIndex(arg => arg === '--target' || arg === '-t');
  const target = (targetArg >= 0 ? args[targetArg + 1] : args.find(arg => arg.startsWith('--target='))?.slice(9))
    ?? env.CARGO_BUILD_TARGET;
  const arch = target ? ({ x86_64: 'x64', aarch64: 'arm64' }[target.split('-')[0]]) : process.arch;
  if (arch === 'x64' || arch === 'arm64') {
    buildArgs.unshift('--config', JSON.stringify({ bundle: { resources: windowsCrtResources(arch) } }));
  }
}

if (process.platform === 'darwin' && !localBuild && !env.TAURI_SIGNING_PRIVATE_KEY) {
  const keyPath = join(homedir(), '.tauri', 'plip-updater.key');
  if (existsSync(keyPath)) env.TAURI_SIGNING_PRIVATE_KEY = keyPath;
}

if (!env.PLIP_OFFICIAL_PLUGIN_SIGNING_KEY_ID || !env.PLIP_OFFICIAL_PLUGIN_SIGNING_PUBKEY) {
  const keyIdPath = join(homedir(), '.tauri', 'plip-plugin-signing.key-id');
  const pubKeyPath = join(homedir(), '.tauri', 'plip-plugin-signing.pub');
  if (existsSync(keyIdPath) && existsSync(pubKeyPath)) {
    const keyId = readFileSync(keyIdPath, 'utf8').trim();
    const pubKey = readFileSync(pubKeyPath, 'utf8').trim();
    if (keyId && pubKey) {
      env.PLIP_OFFICIAL_PLUGIN_SIGNING_KEY_ID ||= keyId;
      env.PLIP_OFFICIAL_PLUGIN_SIGNING_PUBKEY ||= pubKey;
    }
  }
}

if (process.platform === 'darwin' && !env.APPLE_SIGNING_IDENTITY && !env.APPLE_CERTIFICATE &&
    !args.some((arg) => arg === '--no-sign' || arg === '-c' || /^--config(?:=|$)/.test(arg))) {
  const config = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
  if (!config.bundle?.macOS?.signingIdentity) {
    const { stdout } = spawnSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' });
    const identities = Array.from((stdout ?? '').matchAll(/"((?:Apple Development|Developer ID Application):[^"]+)"/g), (match) => match[1]);
    const bundle = join(root, 'src-tauri/target/release/bundle/macos', `${config.productName}.app`);
    const { stderr } = spawnSync('codesign', ['-dvv', bundle], { encoding: 'utf8' });
    const previousSigner = stderr?.match(/^Authority=(.+)$/m)?.[1];
    // Reuse the previous bundle's signing identity to keep access to its Keychain items.
    const signer = identities.find((identity) => identity === previousSigner)
      ?? identities.find((identity) => identity.startsWith('Apple Development:'));
    if (signer) env.APPLE_SIGNING_IDENTITY = signer;
  }
}

// The video download feature ships standalone yt-dlp / quickjs / ffmpeg
// binaries as bundled resources; fetch them before packaging (no-op when the
// cached tags are current). Windows ships `python` rather than `python3`.
if (process.platform === 'darwin' || process.platform === 'win32') {
  const fetchScript = join(root, 'scripts/fetch-ytdlp.py');
  let fetched = false;
  for (const python of ['python3', 'python']) {
    const result = spawnSync(python, [fetchScript], { cwd: root, stdio: 'inherit' });
    if (!result.error && result.status === 0) {
      fetched = true;
      break;
    }
  }
  if (!fetched) {
    throw new Error('Could not fetch the yt-dlp binary for bundling.');
  }
}

const cli = fileURLToPath(new URL('../node_modules/@tauri-apps/cli/tauri.js', import.meta.url));
const result = spawnSync(process.execPath, [cli, 'build', ...buildArgs], { cwd: root, env, stdio: 'inherit' });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;

function windowsCrtResources(arch) {
  const searchRoots = [];
  if (env.VCToolsRedistDir) searchRoots.push(env.VCToolsRedistDir);
  const installerDir = env['ProgramFiles(x86)'] ?? env.ProgramFiles;
  const vswhere = installerDir && join(installerDir, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (vswhere && existsSync(vswhere)) {
    const { stdout } = spawnSync(vswhere, [
      '-latest', '-products', '*', '-requires', 'Microsoft.VisualStudio.Component.VC.Redist.14.Latest',
      '-property', 'installationPath', '-utf8',
    ], { encoding: 'utf8' });
    const install = stdout?.trim();
    const redist = install && join(install, 'VC', 'Redist', 'MSVC');
    if (redist && existsSync(redist)) {
      const versions = readdirSync(redist).filter(name => /^\d+\.\d+\.\d+$/.test(name));
      versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const version of versions) searchRoots.push(join(redist, version));
    }
  }

  const libraries = ['msvcp140.dll', 'vcruntime140.dll'];
  if (arch === 'x64') libraries.push('vcruntime140_1.dll');
  for (const root of searchRoots) {
    const dir = join(root, arch, 'Microsoft.VC143.CRT');
    if (libraries.every(name => existsSync(join(dir, name)))) {
      return Object.fromEntries(libraries.map(name => [join(dir, name), name]));
    }
  }
  throw new Error(`Visual C++ ${arch} runtime files are missing. Install the Visual Studio C++ Redistributable build component or set VCToolsRedistDir.`);
}
