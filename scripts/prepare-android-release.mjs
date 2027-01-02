import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, createReadStream, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';

const apkUrl = /^(?:https:\/\/plip\.ycheung\.cn\/downloads\/[A-Za-z0-9][A-Za-z0-9._-]*\.apk|https:\/\/github\.com\/pskishere\/plip\/releases\/[^\s]+\.apk|https:\/\/(?:www\.)?modelscope\.cn\/(?:models|datasets)\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/resolve\/[A-Za-z0-9._/-]+\/[A-Za-z0-9][A-Za-z0-9._-]*\.apk)$/;
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const windows = process.platform === 'win32';
const config = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));

function buildToolDirectories() {
  const defaultSdk = process.platform === 'darwin' ? join(homedir(), 'Library/Android/sdk')
    : windows ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData/Local'), 'Android/Sdk')
    : join(homedir(), 'Android/Sdk');
  const roots = new Set([process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, defaultSdk].filter(Boolean));
  const directories = [...roots].flatMap(root => {
    const tools = join(root, 'build-tools');
    if (!existsSync(tools)) return [];
    return readdirSync(tools, { withFileTypes: true })
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
      .map(version => join(tools, version));
  });
  return directories.concat((process.env.PATH ?? '').split(delimiter).filter(Boolean));
}

function findTool(directories, names) {
  for (const directory of directories) {
    for (const name of names) {
      const executable = resolve(directory, name);
      try {
        accessSync(executable, constants.X_OK);
        if (statSync(executable).isFile()) return executable;
      } catch (error) {
        if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR' && error.code !== 'EACCES') throw error;
      }
    }
  }
  throw new Error(`找不到 ${names.join(' 或 ')}，请安装 Android SDK Build-Tools 并设置 ANDROID_HOME。`);
}

function runTool(executable, args) {
  return execFileSync(executable, args, { encoding: 'utf8', windowsHide: true });
}

function signerDigests(signer, path) {
  const args = ['verify', '--print-certs', path];
  let output;
  if (windows && signer.toLowerCase().endsWith('.bat')) {
    // Execute the SDK's signer JAR directly to avoid interpolating APK paths into cmd.exe.
    const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, 'bin', 'java.exe') : 'java.exe';
    output = runTool(java, ['-jar', join(dirname(signer), 'lib', 'apksigner.jar'), ...args]);
  } else {
    output = runTool(signer, args);
  }
  const digests = [...output.matchAll(/^Signer #\d+ certificate SHA-256 digest:\s*([a-f0-9]{64})\s*$/gim)]
    .map(([, digest]) => digest.toLowerCase());
  if (!digests.length) throw new Error(`APK 未提供可验证的签名证书：${path}`);
  return digests.sort();
}

function inspectApk(input, aapt, signer) {
  const path = resolve(input);
  if (!path.toLowerCase().endsWith('.apk') || !statSync(path).isFile()) throw new Error('请输入 APK 文件路径。');
  const packageInfo = runTool(aapt, ['dump', 'badging', path]).match(/^package: (.*)$/m)?.[1] ?? '';
  if (packageInfo.match(/\bname='([^']+)'/)?.[1] !== config.identifier) {
    throw new Error(`APK 包名必须为 ${config.identifier}。`);
  }
  const version = packageInfo.match(/\bversionName='([^']+)'/)?.[1];
  const build = Number(packageInfo.match(/\bversionCode='(\d+)'/)?.[1]);
  if (!versionPattern.test(version ?? '') || !Number.isInteger(build) || build < 1 || build > 2_100_000_000) {
    throw new Error('APK 需要三段数字版本号和有效的 versionCode。');
  }
  return { path, version, build, digests: signerDigests(signer, path) };
}

async function main() {
  const rawArgs = process.argv.slice(2);
  const positional = [];
  const mirrors = [];
  let eink = false;
  for (let i = 0; i < rawArgs.length; i += 1) {
    if (rawArgs[i] === '--mirror-url' && rawArgs[i + 1]) {
      mirrors.push(rawArgs[++i].trim());
    } else if (rawArgs[i] === '--eink') {
      eink = true;
    } else {
      positional.push(rawArgs[i]);
    }
  }
  const [input, url, previous, ...extra] = positional;
  if (!input || !url || extra.length) {
    throw new Error('用法：pnpm app:release:android [--eink] <已签名的 APK> <APK 地址> [上一版 APK] [--mirror-url <镜像 APK 地址>]');
  }
  for (const candidate of [url, ...mirrors]) {
    if (candidate.length > 2048 || candidate.trim() !== candidate || !apkUrl.test(candidate) || candidate.includes('..')) {
      throw new Error(`Android 更新包地址不受支持（需官网 / ModelScope / GitHub Releases）：${candidate}`);
    }
  }

  const directories = buildToolDirectories();
  const aapt = findTool(directories, windows ? ['aapt2.exe', 'aapt.exe'] : ['aapt2', 'aapt']);
  const signer = findTool(directories, windows ? ['apksigner.bat', 'apksigner.exe'] : ['apksigner']);
  const apk = inspectApk(input, aapt, signer);
  if (previous) {
    const installed = inspectApk(previous, aapt, signer);
    if (apk.build <= installed.build) throw new Error('新版 APK 的 versionCode 必须大于上一版。');
    if (apk.digests.join() !== installed.digests.join()) throw new Error('新版 APK 的签名证书与上一版不一致。');
  }

  const hash = createHash('sha256');
  for await (const chunk of createReadStream(apk.path)) hash.update(chunk);
  const uniqueMirrors = [...new Set(mirrors.filter(item => item !== url))];
  const field = eink ? 'android_eink' : 'android';
  const metadata = {
    version: apk.version,
    [field]: {
      url,
      ...(uniqueMirrors.length > 0 && { mirrors: uniqueMirrors }),
      build: apk.build,
      sha256: hash.digest('hex'),
    },
  };
  process.stdout.write(JSON.stringify(metadata, null, 2) + '\n');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
