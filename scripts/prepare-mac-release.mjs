// Stage the signed archive and its GitHub Releases feed. Publishing is a separate action.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const config = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.conf.json'), 'utf8'));
const mac = JSON.parse(readFileSync(join(root, 'src-tauri/tauri.macos.conf.json'), 'utf8'));
const rawArgs = process.argv.slice(2);
const positional = [];
const mirrors = [];
for (let i = 0; i < rawArgs.length; i += 1) {
  if (rawArgs[i] === '--mirror-url' && rawArgs[i + 1]) {
    mirrors.push(rawArgs[++i].trim());
  } else {
    positional.push(rawArgs[i]);
  }
}
const app = resolve(positional[0] ?? join(root, 'src-tauri/target/release/bundle/macos', config.productName + '.app'));
const info = join(app, 'Contents/Info.plist');
const plist = key => execFileSync('plutil', ['-extract', key, 'raw', info], { encoding: 'utf8' }).trim();
const version = plist('CFBundleShortVersionString');
const buildValue = plist('CFBundleVersion');
const build = /^[1-9]\d{0,8}$/.test(buildValue) ? Number(buildValue) : null;
const updateVersion = build == null ? version : `${version}+build.${build}`;
const binary = join(app, 'Contents/MacOS', plist('CFBundleExecutable'));
const architectures = execFileSync('lipo', ['-archs', binary], { encoding: 'utf8' }).trim().split(/\s+/);
const platformArch = { arm64: 'aarch64', x86_64: 'x86_64' };
if (!architectures.every(arch => Object.hasOwn(platformArch, arch))) throw new Error('Unsupported Mac architecture');
const target = architectures.length === 1 ? platformArch[architectures[0]] : 'universal';
const filename = `${config.productName}-mac-${target}.app.tar.gz`;
const githubFeed = mac.plugins.updater.endpoints.find(endpoint => new URL(endpoint).hostname === 'github.com');
if (!githubFeed) throw new Error('Missing GitHub release feed');
const feed = new URL(githubFeed);
const asset = new URL(`../../download/v${version}/${filename}`, feed);
const archive = join(dirname(app), basename(app) + '.tar.gz');
if (build != null) {
  const env = { ...process.env };
  const keyPath = join(homedir(), '.tauri', 'plip-updater.key');
  if (!env.TAURI_SIGNING_PRIVATE_KEY && !env.TAURI_SIGNING_PRIVATE_KEY_PATH && existsSync(keyPath)) {
    env.TAURI_SIGNING_PRIVATE_KEY_PATH = keyPath;
  }
  const signer = fileURLToPath(new URL('../node_modules/@tauri-apps/cli/tauri.js', import.meta.url));
  execFileSync(process.execPath, [signer, 'signer', 'sign', '--app-version', updateVersion, archive], { env });
}
const signature = readFileSync(archive + '.sig', 'utf8').trim();
if (!signature) throw new Error('Missing update signature');
const platforms = Object.fromEntries(architectures.map(arch => [
  'darwin-' + platformArch[arch], {
    signature,
    url: asset.href,
    ...(mirrors.length > 0 && { mirrors }),
    ...(build != null && { build }),
  },
]));
const out = resolve(positional[1] ?? join(root, 'src-tauri/target/releases/plip/mac', 'v' + version));
mkdirSync(out, { recursive: true });
copyFileSync(archive, join(out, filename));
copyFileSync(archive + '.sig', join(out, filename + '.sig'));
writeFileSync(join(out, basename(feed.pathname)), JSON.stringify({ version: updateVersion, platforms }, null, 2) + '\n');
console.log('Mac release files ready in', out);
