#!/usr/bin/env node
/**
 * Sync Plip's pinned offline runtimes, speech/ASR models, and Mozilla Bergamot
 * translation packs into a local directory structured for a free ModelScope
 * repository, verifying every file's exact byte size and SHA-256 checksum.
 *
 * Usage:
 *   node scripts/sync-modelscope-mirror.mjs --repo <owner/repo> [--out ./.modelscope-mirror]
 *   node scripts/sync-modelscope-mirror.mjs --repo <owner/repo> --manifest-only
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { buildModelMirrorsManifest, MODELSCOPE_ASSET_PATHS } from '../server/model-mirrors.mjs';

const execFileAsync = promisify(execFile);

const OFFICIAL_ASSETS = [
  {
    id: 'llama-cpp-b12894-macos-arm64',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12894/llama-b12894-bin-macos-arm64.tar.gz',
    size: 16_978_875,
    sha256: '98c11a603b1f2ccc68ef127741335a43731c10f734a6a5dd2006d90440ba91b8',
  },
  {
    id: 'llama-cpp-b12894-macos-x64',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12894/llama-b12894-bin-macos-x64.tar.gz',
    size: 12_708_962,
    sha256: 'cc8b0a76c8458fbaf32b5dc201526d44d71ac755ec2636289985a7847e910189',
  },
  {
    id: 'llama-cpp-b12894-win-arm64',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12894/llama-b12894-bin-win-cpu-arm64.zip',
    size: 13_457_189,
    sha256: 'c2cab6857415cb4b74d4d4dd1f82c4cb888bca5de47a40dae42660036c3de0f8',
  },
  {
    id: 'llama-cpp-b12894-win-x64',
    url: 'https://github.com/ggml-org/llama.cpp/releases/download/b12894/llama-b12894-bin-win-cpu-x64.zip',
    size: 25_430_926,
    sha256: '98ce6d0a8b081afd9fc5b89f2af9ead030fc4ea9d54957eddd778e573c7ae52f',
  },
  {
    id: 'sherpa-onnx-v1.13.8-macos-arm64',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-osx-arm64-shared-lib.tar.bz2',
    size: 8_773_198,
    sha256: 'ae77050cdae565496059d96f5ab33d77b397a0864282a4e4a26e3b3b3effb948',
  },
  {
    id: 'sherpa-onnx-v1.13.8-macos-x64',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-osx-x64-shared-lib.tar.bz2',
    size: 10_014_197,
    sha256: '0f88371565a06372889c76266e253abd1b415fcc6f98232cabd968933efb0711',
  },
  {
    id: 'sherpa-onnx-v1.13.8-win-x64',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-win-x64-shared-MT-Release-lib.tar.bz2',
    size: 8_032_957,
    sha256: 'b8eedf41bd6d3779218887b48367bb7a3ece5aaa7667f01f69ee823a12b0a9e7',
  },
  {
    id: 'sherpa-onnx-v1.13.8-win-arm64',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/v1.13.8/sherpa-onnx-v1.13.8-win-arm64-shared-MT-Release-lib.tar.bz2',
    size: 7_622_849,
    sha256: '22cd2b2b5e35c1132abc74a91ee77f683645437382617af6a4bd5818b9c509f4',
  },
  {
    id: 'sherpa-zipvoice-int8-zh-en',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-zipvoice-distill-int8-zh-en-emilia.tar.bz2',
    size: 109_162_785,
    sha256: '77219c8b40f4ee8d73a7f902305ff6c1128ef9b54461c41b4ca6ed890b6c2803',
  },
  {
    id: 'sherpa-zipvoice-fp32-zh-en',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/sherpa-onnx-zipvoice-distill-fp32-zh-en-emilia.tar.bz2',
    size: 477_800_463,
    sha256: '3b6729d03bf4ba64deeec113048bdbbe55dbc30580b609be76342e0099fd23a8',
  },
  {
    id: 'sherpa-vocos-24khz',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos_24khz.onnx',
    size: 54_157_409,
    sha256: 'bcb3b970e384161c4d634f0bb9e999ff1c471b34c9bc0b1049a5014065ed3cc0',
  },
  {
    id: 'sherpa-sense-voice-int8',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2',
    size: 163_002_883,
    sha256: '7d1efa2138a65b0b488df37f8b89e3d91a60676e416f515b952358d83dfd347e',
  },
  {
    id: 'speech-cpp-v0.20.3-macos-arm64',
    url: 'https://github.com/nyosegawa/speech.cpp/releases/download/v0.20.3/speech-0.20.3-macos-arm64-metal.zip',
    size: 7_305_581,
    sha256: '5e572f8b8fa0c000ada1bebea43a8afb4155fc99d570368375d26d4fe4d8ed22',
  },
  {
    id: 'speech-cpp-v0.20.3-win-x64',
    url: 'https://github.com/nyosegawa/speech.cpp/releases/download/v0.20.3/speech-0.20.3-windows-x64-vulkan.zip',
    size: 21_526_457,
    sha256: 'e4e7c6d9d8e4d136f0dd5227088a5bcbe2f360810c33c42697c047a409d72089',
  },
  {
    id: 'qwen3-tts-0.6b-customvoice-q6_k',
    url: 'https://huggingface.co/sakasegawa/Qwen3-TTS-12Hz-0.6B-CustomVoice-GGUF/resolve/fd9df9364613a92a86b4137074bc281204823033/Qwen3-TTS-12Hz-0.6B-CustomVoice-Q6_K.gguf',
    size: 994_183_424,
    sha256: '417a2e42aaa992cc1d3eb8aad48fe5bafa78af0c3eaeccc0d8c068a20d4045c5',
  },
];

const HY_MT3_ASSET = {
  id: 'hy-mt3-1.8b-q4_k_m',
  url: 'https://www.modelscope.cn/models/Tencent-Hunyuan/Hy-MT3-1.8B-GGUF/resolve/d90a5d2b61c8598c9cc313464bd74930f526fb2b/Hy-MT3-1.8B-Q4_K_M.gguf',
  size: 1_348_432_160,
  sha256: 'bae6e591103654ff43ef0de7d1492f6e6df1f955505f6bb2cc52e86fc399a942',
};

const BERGAMOT_HOST = 'https://storage.googleapis.com/moz-fx-translations-data--303e-prod-translations-data/';
const BERGAMOT_RELEASES = ['Release Android', 'Release', 'Release Desktop', 'Nightly'];
const DEFAULT_BERGAMOT_LANGS = ['zh', 'zh_hant', 'en', 'ja', 'ko', 'fr', 'es', 'de'];

function parseArgs(argv) {
  const opts = {
    repo: '',
    revision: 'master',
    out: resolve('.modelscope-mirror'),
    bergamotLangs: DEFAULT_BERGAMOT_LANGS,
    includeHyMt: false,
    manifestOnly: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo') opts.repo = argv[++i] ?? '';
    else if (arg === '--revision') opts.revision = argv[++i] ?? 'master';
    else if (arg === '--out') opts.out = resolve(argv[++i] ?? '.modelscope-mirror');
    else if (arg === '--bergamot-langs') {
      const val = (argv[++i] ?? '').trim();
      if (val === 'none') opts.bergamotLangs = [];
      else if (val === 'all') opts.bergamotLangs = ['*'];
      else opts.bergamotLangs = val.split(',').map(s => s.trim()).filter(Boolean);
    } else if (arg === '--include-hy-mt') opts.includeHyMt = true;
    else if (arg === '--manifest-only') opts.manifestOnly = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node scripts/sync-modelscope-mirror.mjs --repo <owner/repo> [options]

Options:
  --repo <owner/repo>         Target ModelScope model repo (e.g. pskishere/plip-offline-models)
  --revision <branch>         ModelScope git branch/tag (default: master)
  --out <dir>                 Local staging directory (default: ./.modelscope-mirror)
  --bergamot-langs <list>     Comma-separated Bergamot languages, "all", or "none"
                              (default: ${DEFAULT_BERGAMOT_LANGS.join(',')})
  --include-hy-mt             Also copy Hy-MT3-1.8B-Q4_K_M.gguf (normally not needed:
                              Tencent's official ModelScope repo is already built in)
  --manifest-only             Only generate model-mirrors.json without downloading files
`);
      process.exit(0);
    }
  }
  if (!opts.repo) {
    throw new Error('Missing --repo <owner/repo>. Run with --help for usage.');
  }
  return opts;
}

async function sha256File(path) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function curlDownload(url, dest) {
  await execFileAsync(
    'curl',
    ['-fsSL', '--retry', '5', '--retry-delay', '2', '--connect-timeout', '20', '-C', '-', '-o', dest, url],
    { maxBuffer: 10 * 1024 * 1024 },
  );
}

async function runPool(items, concurrency, worker) {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const item = items[cursor++];
      await worker(item);
    }
  });
  await Promise.all(runners);
}

async function downloadExact(url, dest, expectedSize, expectedSha256) {
  if (existsSync(dest)) {
    const size = statSync(dest).size;
    if (size === expectedSize && (await sha256File(dest)) === expectedSha256) {
      console.log(`  [ok/cached] ${dest}`);
      return;
    }
    rmSync(dest, { force: true });
  }
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = dest + '.part';
  if (existsSync(tmp) && statSync(tmp).size > expectedSize) {
    rmSync(tmp, { force: true });
  }
  console.log(`  [downloading] ${url} -> ${dest}`);
  await curlDownload(url, tmp);
  const actualSize = statSync(tmp).size;
  const actualSha = await sha256File(tmp);
  if (actualSize !== expectedSize || actualSha !== expectedSha256) {
    rmSync(tmp, { force: true });
    throw new Error(`Checksum mismatch for ${url}: size=${actualSize} sha=${actualSha}`);
  }
  renameSync(tmp, dest);
  console.log(`  [verified] ${dest} (${(actualSize / 1048576).toFixed(1)} MB)`);
}

async function syncBergamot(outDir, langs) {
  if (langs.length === 0) return;
  const root = join(outDir, 'bergamot');
  mkdirSync(join(root, 'db'), { recursive: true });

  console.log('Syncing Mozilla Bergamot registry...');
  const registryPath = join(root, 'db', 'models.json');
  rmSync(registryPath + '.part', { force: true });
  await curlDownload(new URL('db/models.json', BERGAMOT_HOST).href, registryPath + '.part');
  renameSync(registryPath + '.part', registryPath);
  const registry = JSON.parse(readFileSync(registryPath, 'utf8'));

  const allowAll = langs.includes('*');
  const langSet = new Set(langs);
  const filesToFetch = new Map();

  for (const [pair, candidates] of Object.entries(registry.models ?? {})) {
    const [from, to] = pair.split('-');
    if (!allowAll && !(langSet.has(from) && langSet.has(to))) continue;
    const preferred = BERGAMOT_RELEASES.map(s => candidates.find(m => m.releaseStatus === s)).find(Boolean);
    if (!preferred?.files) continue;
    const { model, lexicalShortlist, vocab, srcVocab, trgVocab } = preferred.files;
    for (const file of [model, lexicalShortlist, vocab, srcVocab, trgVocab].filter(Boolean)) {
      filesToFetch.set(file.path, file);
    }
  }

  console.log(`Syncing ${filesToFetch.size} Bergamot model files...`);
  await runPool([...filesToFetch.entries()], 4, async ([relPath, file]) => {
    const dest = join(root, relPath);
    if (existsSync(dest)) {
      try {
        const inflated = gunzipSync(readFileSync(dest));
        const sha = createHash('sha256').update(inflated).digest('hex');
        if ((!file.uncompressedSize || inflated.byteLength === file.uncompressedSize)
          && (!file.uncompressedHash || sha === file.uncompressedHash)) {
          console.log(`  [ok/cached] bergamot/${relPath}`);
          return;
        }
      } catch {
        // Re-download corrupted file.
      }
      rmSync(dest, { force: true });
    }
    mkdirSync(dirname(dest), { recursive: true });
    const tmp = dest + '.part';
    const url = new URL(relPath, BERGAMOT_HOST).href;
    await curlDownload(url, tmp);
    const compressed = readFileSync(tmp);
    const inflated = gunzipSync(compressed);
    const sha = createHash('sha256').update(inflated).digest('hex');
    if (file.uncompressedSize && inflated.byteLength !== file.uncompressedSize) {
      rmSync(tmp, { force: true });
      throw new Error(`Size mismatch for ${relPath}`);
    }
    if (file.uncompressedHash && sha !== file.uncompressedHash) {
      rmSync(tmp, { force: true });
      throw new Error(`SHA-256 mismatch for ${relPath}`);
    }
    renameSync(tmp, dest);
    console.log(`  [verified] bergamot/${relPath} (${(compressed.byteLength / 1048576).toFixed(2)} MB)`);
  });
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  mkdirSync(opts.out, { recursive: true });

  const override = {
    updatedAt: new Date().toISOString(),
    ...(opts.includeHyMt
      ? {
        assets: {
          'hy-mt3-1.8b-q4_k_m': [
            `https://www.modelscope.cn/models/${opts.repo}/resolve/${opts.revision}/models/Hy-MT3-1.8B-Q4_K_M.gguf`,
          ],
        },
      }
      : {}),
  };
  const manifest = buildModelMirrorsManifest({
    modelscopeRepo: opts.repo,
    modelscopeRevision: opts.revision,
    override,
  });
  const manifestPath = join(opts.out, 'model-mirrors.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

  if (!opts.manifestOnly) {
    const assets = opts.includeHyMt ? [...OFFICIAL_ASSETS, HY_MT3_ASSET] : OFFICIAL_ASSETS;
    console.log(`Syncing ${assets.length} verified runtime/model assets...`);
    await runPool(assets, 3, async (asset) => {
      const relPath = asset.id === 'hy-mt3-1.8b-q4_k_m'
        ? 'models/Hy-MT3-1.8B-Q4_K_M.gguf'
        : MODELSCOPE_ASSET_PATHS[asset.id];
      if (!relPath) return;
      await downloadExact(asset.url, join(opts.out, relPath), asset.size, asset.sha256);
    });
    await syncBergamot(opts.out, opts.bergamotLangs);
  }

  writeFileSync(join(opts.out, '.gitattributes'), [
    '*.gguf filter=lfs diff=lfs merge=lfs -text',
    '*.onnx filter=lfs diff=lfs merge=lfs -text',
    '*.bz2 filter=lfs diff=lfs merge=lfs -text',
    '*.gz filter=lfs diff=lfs merge=lfs -text',
    '*.zip filter=lfs diff=lfs merge=lfs -text',
    '*.apk filter=lfs diff=lfs merge=lfs -text',
    '*.dmg filter=lfs diff=lfs merge=lfs -text',
    '',
  ].join('\n'));

  console.log('\nDone! Generated mirror manifest:', manifestPath);
  console.log('\nNext steps:');
  console.log(`  1. Push ${opts.out} to ModelScope repo https://www.modelscope.cn/models/${opts.repo}`);
  console.log('     (e.g. git init && git lfs install && git add . && git commit -m "sync" && git push)');
  console.log('  2. Enable on plip.ycheung.cn (zero VPS disk needed!):');
  console.log(`     Add PLIP_MODELSCOPE_MIRROR_REPO=${opts.repo} to /etc/plip-control/service.env`);
  console.log('     and restart: sudo systemctl restart plip-control');
  console.log('     (or copy model-mirrors.json to /var/lib/plip-control/model-mirrors.json for instant hot reload)');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
