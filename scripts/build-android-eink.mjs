#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

const ROOT = resolve(import.meta.dirname, '..');
const TAURI_DIR = join(ROOT, 'src-tauri');
const ANDROID_GEN = join(TAURI_DIR, 'gen/android');
const ANDROID_APP_MAIN = join(ANDROID_GEN, 'app/src/main');
const GRADLE_APP = join(ANDROID_GEN, 'app/build.gradle.kts');
const HEAVY_NATIVE_LIBS = [
  'libplip_local_mt.so',
  'libsherpa-onnx-c-api.so',
  'libonnxruntime.so',
];

function parseArgs(argv) {
  let target = 'universal';
  let debug = false;
  let outputDir = join(ROOT, 'dist-android');
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--target' && argv[i + 1]) {
      target = argv[++i];
    } else if (arg === '--debug') {
      debug = true;
    } else if (arg === '--out' && argv[i + 1]) {
      outputDir = resolve(argv[++i]);
    } else if (arg === '-h' || arg === '--help') {
      console.log(
        '用法: node scripts/build-android-eink.mjs [--target universal|aarch64|armv7] [--debug] [--out <dir>]',
      );
      process.exit(0);
    }
  }
  if (!['universal', 'aarch64', 'armv7'].includes(target)) {
    throw new Error(`不支持的目标架构: ${target}（可选 universal / aarch64 / armv7）`);
  }
  return { target, debug, outputDir };
}

function resolveAndroidSdk() {
  const defaultSdk = process.platform === 'darwin'
    ? join(homedir(), 'Library/Android/sdk')
    : process.platform === 'win32'
      ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData/Local'), 'Android/Sdk')
      : join(homedir(), 'Android/Sdk');
  const sdk = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, defaultSdk]
    .find((candidate) => candidate && existsSync(candidate));
  if (!sdk) {
    throw new Error('找不到 Android SDK，请设置 ANDROID_HOME。');
  }
  const ndkRoot = join(sdk, 'ndk');
  const ndk = [process.env.NDK_HOME, process.env.ANDROID_NDK_HOME]
    .find((candidate) => candidate && existsSync(candidate))
    || (existsSync(ndkRoot)
      ? readdirSync(ndkRoot)
          .filter((name) => !name.startsWith('.'))
          .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
          .map((name) => join(ndkRoot, name))[0]
      : undefined);
  if (!ndk) {
    throw new Error(`在 ${ndkRoot} 下找不到 Android NDK，请设置 NDK_HOME。`);
  }
  const buildToolsRoot = join(sdk, 'build-tools');
  const buildTools = existsSync(buildToolsRoot)
    ? readdirSync(buildToolsRoot)
        .filter((name) => !name.startsWith('.'))
        .sort((a, b) => b.localeCompare(a, 'en', { numeric: true }))
        .map((name) => join(buildToolsRoot, name))[0]
    : undefined;
  if (!buildTools) {
    throw new Error(`在 ${buildToolsRoot} 下找不到 Android Build-Tools。`);
  }
  return { sdk, ndk, buildTools };
}

function resolveJavaHome() {
  if (process.env.JAVA_HOME && existsSync(process.env.JAVA_HOME)) {
    return process.env.JAVA_HOME;
  }
  const candidates = [
    '/Applications/Android Studio.app/Contents/jbr/Contents/Home',
    '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
    '/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home',
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  if (process.platform === 'darwin') {
    for (const version of ['17', '21', '']) {
      const args = version ? ['-v', version] : [];
      const res = spawnSync('/usr/libexec/java_home', args, { encoding: 'utf8' });
      const found = res.stdout?.trim();
      if (res.status === 0 && found && existsSync(found)) return found;
    }
  }
  return undefined;
}

function run(command, args, env, cwd = ROOT) {
  const res = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`命令执行失败 (${res.status}): ${command} ${args.join(' ')}`);
  }
}

function ensureSigningKeystore(env) {
  if (process.env.PLIP_EINK_KEYSTORE && existsSync(process.env.PLIP_EINK_KEYSTORE)) {
    return {
      keystore: process.env.PLIP_EINK_KEYSTORE,
      alias: process.env.PLIP_EINK_KEY_ALIAS || 'plip',
      pass: process.env.PLIP_EINK_KEYSTORE_PASS || 'android',
      type: process.env.PLIP_EINK_KEYSTORE_TYPE || 'pkcs12',
    };
  }
  const androidDir = join(homedir(), '.android');
  const debugKeystore = join(androidDir, 'debug.keystore');
  if (existsSync(debugKeystore)) {
    return {
      keystore: debugKeystore,
      alias: 'androiddebugkey',
      pass: 'android',
      type: 'jks',
    };
  }
  mkdirSync(androidDir, { recursive: true });
  const localKeystore = join(androidDir, 'plip-eink-local.p12');
  if (!existsSync(localKeystore)) {
    run(
      'keytool',
      [
        '-genkeypair',
        '-v',
        '-keystore', localKeystore,
        '-storetype', 'PKCS12',
        '-alias', 'plip-eink',
        '-keyalg', 'RSA',
        '-keysize', '2048',
        '-validity', '10000',
        '-storepass', 'plip-eink',
        '-keypass', 'plip-eink',
        '-dname', 'CN=Plip E-Ink Local, O=Plip, C=CN',
      ],
      env,
    );
  }
  return {
    keystore: localKeystore,
    alias: 'plip-eink',
    pass: 'plip-eink',
    type: 'pkcs12',
  };
}

function findApk(dir, suffix) {
  if (!existsSync(dir)) return null;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = findApk(full, suffix);
      if (nested) return nested;
    } else if (entry.name.endsWith(suffix)) {
      return full;
    }
  }
  return null;
}

function stripHeavyNativeLibs() {
  const jniRoot = join(ANDROID_APP_MAIN, 'jniLibs');
  if (!existsSync(jniRoot)) return;
  for (const abi of readdirSync(jniRoot)) {
    const abiDir = join(jniRoot, abi);
    for (const lib of HEAVY_NATIVE_LIBS) {
      const file = join(abiDir, lib);
      if (existsSync(file)) rmSync(file, { force: true });
    }
  }
}

function ensureLegacyPackaging() {
  if (!existsSync(GRADLE_APP)) return;
  const content = readFileSync(GRADLE_APP, 'utf8');
  if (!content.includes('useLegacyPackaging')) {
    writeFileSync(
      GRADLE_APP,
      `${content}\nandroid { packaging { jniLibs { useLegacyPackaging = true } } }\n`,
      'utf8',
    );
  }
}

function main() {
  const { target, debug, outputDir } = parseArgs(process.argv.slice(2));
  const { sdk, ndk, buildTools } = resolveAndroidSdk();
  const javaHome = resolveJavaHome();
  const env = {
    ...process.env,
    ANDROID_HOME: sdk,
    ANDROID_SDK_ROOT: sdk,
    NDK_HOME: ndk,
    ANDROID_NDK_HOME: ndk,
    PLIP_EINK_BUILD: '1',
    PLIP_ALLOW_SAME_VERSION_PLUGIN_REBUILD: '1',
    ...(javaHome ? { JAVA_HOME: javaHome, PATH: `${join(javaHome, 'bin')}:${process.env.PATH ?? ''}` } : {}),
  };

  if (!existsSync(join(ANDROID_APP_MAIN, 'AndroidManifest.xml'))) {
    console.log('[eink] 初始化 Tauri Android 工程...');
    run('pnpm', ['tauri', 'android', 'init', '--ci', '--skip-targets-install'], env);
  }

  console.log('[eink] 同步 Android 资源、Manifest 与原生桥接代码...');
  cpSync(join(TAURI_DIR, 'icons/android'), join(ANDROID_APP_MAIN, 'res'), { recursive: true });
  cpSync(join(TAURI_DIR, 'android-app/AndroidManifest.xml'), join(ANDROID_APP_MAIN, 'AndroidManifest.xml'));
  cpSync(
    join(TAURI_DIR, 'android-app/MainActivity.kt'),
    join(ANDROID_APP_MAIN, 'java/com/pskishere/plip/MainActivity.kt'),
  );
  cpSync(
    join(TAURI_DIR, 'android-app/VideoBackground.kt'),
    join(ANDROID_APP_MAIN, 'java/com/pskishere/plip/VideoBackground.kt'),
  );

  stripHeavyNativeLibs();
  ensureLegacyPackaging();

  const targets = target === 'universal' ? ['aarch64', 'armv7'] : [target];
  const tauriArgs = [
    'tauri',
    'android',
    'build',
    '--ci',
    '--apk',
    '--config',
    'src-tauri/tauri.android.eink.conf.json',
    ...(debug ? ['--debug'] : []),
    ...targets.flatMap((t) => ['--target', t]),
  ];

  console.log(`[eink] 开始编译墨水屏精简版 APK (targets: ${targets.join(', ')}, mode: ${debug ? 'debug' : 'release'})...`);
  run('pnpm', tauriArgs, env);

  const apkOutRoot = join(ANDROID_GEN, 'app/build/outputs/apk');
  const version = JSON.parse(readFileSync(join(TAURI_DIR, 'tauri.conf.json'), 'utf8')).version;
  mkdirSync(outputDir, { recursive: true });
  const archSuffix = target === 'universal' ? '' : `-${target}`;
  const finalApk = join(outputDir, `Plip-${version}-android-eink${archSuffix}${debug ? '-debug' : ''}.apk`);

  if (debug) {
    const built = findApk(apkOutRoot, '-debug.apk');
    if (!built) throw new Error(`找不到编译输出的 debug APK（目录：${apkOutRoot}）`);
    cpSync(built, finalApk);
  } else {
    const unsigned = findApk(apkOutRoot, 'release-unsigned.apk') || findApk(apkOutRoot, 'release.apk');
    if (!unsigned) throw new Error(`找不到编译输出的 release APK（目录：${apkOutRoot}）`);
    const aligned = join(outputDir, `.aligned-${Date.now()}.apk`);
    const zipalign = join(buildTools, process.platform === 'win32' ? 'zipalign.exe' : 'zipalign');
    const apksigner = join(buildTools, process.platform === 'win32' ? 'apksigner.bat' : 'apksigner');
    const signing = ensureSigningKeystore(env);
    try {
      execFileSync(zipalign, ['-f', '-p', '4', unsigned, aligned], { env, stdio: 'inherit' });
      execFileSync(
        apksigner,
        [
          'sign',
          '--ks', signing.keystore,
          '--ks-type', signing.type,
          '--ks-key-alias', signing.alias,
          '--ks-pass', `pass:${signing.pass}`,
          '--out', finalApk,
          aligned,
        ],
        { env, stdio: 'inherit' },
      );
      execFileSync(apksigner, ['verify', '--print-certs', finalApk], { env, stdio: 'inherit' });
    } finally {
      if (existsSync(aligned)) rmSync(aligned, { force: true });
    }
  }

  const sizeMb = (statSync(finalApk).size / (1024 * 1024)).toFixed(2);
  console.log(`\n[eink] 墨水屏精简版 APK 构建完成：${finalApk} (${sizeMb} MB)`);
}

main();
