import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
const releaseBuild = env.PLIP_UPDATE_BUILD;
if (releaseBuild && !/^[1-9]\d{0,8}$/.test(releaseBuild)) {
  throw new Error('PLIP_UPDATE_BUILD must be a positive build number of up to nine digits.');
}
const macReleaseConfig = releaseBuild && process.platform === 'darwin'
  ? { bundle: { macOS: { bundleVersion: releaseBuild } } }
  : null;
const config = localBuild ? localConfig : macReleaseConfig;
const buildArgs = config ? ['--config', JSON.stringify(config), ...args] : args;

if (process.platform === 'darwin' && !localBuild && !env.TAURI_SIGNING_PRIVATE_KEY) {
  const keyPath = join(homedir(), '.tauri', 'plip-updater.key');
  if (existsSync(keyPath)) env.TAURI_SIGNING_PRIVATE_KEY = keyPath;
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

const cli = fileURLToPath(new URL('../node_modules/@tauri-apps/cli/tauri.js', import.meta.url));
const result = spawnSync(process.execPath, [cli, 'build', ...buildArgs], { cwd: root, env, stdio: 'inherit' });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
