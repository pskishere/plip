import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import {
  buildModelMirrorsManifest,
  createModelMirrorsStore,
  MODELSCOPE_ASSET_PATHS,
} from './model-mirrors.mjs';
import { createReleaseStore, updateFor } from './plip-releases.mjs';
import { translationModelsApi } from './translation-models.mjs';

test('buildModelMirrorsManifest expands ModelScope repo and strips unsafe URLs', () => {
  const manifest = buildModelMirrorsManifest({
    modelscopeRepo: 'pskishere/plip-offline-models',
    override: {
      updatedAt: '2026-12-29T16:00:00Z',
      assets: {
        'sherpa-vocos-24khz': [
          'https://cdn.example.cn/vocos.onnx',
          'http://insecure.example.cn/vocos.onnx',
          'https://127.0.0.1/vocos.onnx',
          'https://user:pass@cdn.example.cn/vocos.onnx',
        ],
      },
      githubPrefixes: ['https://gh-proxy.example.cn/', 'http://bad.example/'],
    },
  });

  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.modelscopeRepo, 'pskishere/plip-offline-models');
  assert.ok(manifest.assets['hy-mt3-1.8b-q4_k_m'].some(url => url.startsWith('https://www.modelscope.cn/models/Tencent-Hunyuan/Hy-MT3-1.8B-GGUF/resolve/')));
  assert.ok(manifest.assets['hy-mt3-1.8b-q4_k_m'].some(url => url.startsWith('https://hf-mirror.com/tencent/Hy-MT3-1.8B-GGUF/resolve/')));
  assert.deepEqual(manifest.assets['sherpa-vocos-24khz'], [
    'https://cdn.example.cn/vocos.onnx',
    'https://www.modelscope.cn/models/pskishere/plip-offline-models/resolve/master/models/vocos_24khz.onnx',
  ]);
  for (const id of Object.keys(MODELSCOPE_ASSET_PATHS)) {
    assert.ok(manifest.assets[id]?.length >= 1, `missing mirror for ${id}`);
  }
  assert.deepEqual(manifest.bergamotBases, [
    'https://www.modelscope.cn/models/pskishere/plip-offline-models/resolve/master/bergamot/',
  ]);
  assert.deepEqual(manifest.githubPrefixes, ['https://gh-proxy.example.cn/']);
});

test('createModelMirrorsStore hot-reloads state directory override', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plip-mirrors-'));
  try {
    const store = createModelMirrorsStore({ directory: dir });
    assert.equal(store.getManifest().modelscopeRepo, undefined);
    writeFileSync(join(dir, 'model-mirrors.json'), JSON.stringify({
      modelscopeRepo: 'alice/plip-models',
    }));
    const updated = store.getManifest();
    assert.equal(updated.modelscopeRepo, 'alice/plip-models');
    assert.deepEqual(store.getBergamotBases(), [
      'https://www.modelscope.cn/models/alice/plip-models/resolve/master/bergamot/',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plip-releases supports ModelScope & custom CDN mirrors and route selection in updateFor', () => {
  const dir = mkdtempSync(join(tmpdir(), 'plip-releases-'));
  try {
    const store = createReleaseStore(dir, { extraDownloadHosts: ['dl.plip.ycheung.cn'] });
    const published = store.publish({
      version: '1.1.0',
      downloads: {
        macos: 'https://github.com/pskishere/plip/releases/download/v1.1.0/Plip-1.1.0-mac-arm64.dmg',
      },
      downloads_cn: {
        macos: 'https://www.modelscope.cn/models/pskishere/plip-releases/resolve/master/Plip-1.1.0-mac-arm64.dmg',
      },
      platforms: {
        'darwin-aarch64': {
          url: 'https://github.com/pskishere/plip/releases/download/v1.1.0/Plip-mac-aarch64.app.tar.gz',
          mirrors: [
            'https://www.modelscope.cn/models/pskishere/plip-releases/resolve/master/Plip-mac-aarch64.app.tar.gz',
          ],
          signature: 'c2lnbmF0dXJl',
          build: 140,
        },
      },
      android: {
        url: 'https://github.com/pskishere/plip/releases/download/v1.1.0/Plip-1.1.0-android-arm64.apk',
        mirrors: [
          'https://www.modelscope.cn/models/pskishere/plip-releases/resolve/master/Plip-1.1.0-android-arm64.apk',
          'https://dl.plip.ycheung.cn/releases/Plip-1.1.0-android-arm64.apk',
        ],
        build: 1000140,
        sha256: 'ab'.repeat(32),
      },
    });
    assert.equal(published.android.mirrors.length, 2);

    const cnUpdate = updateFor(published, 'darwin-aarch64', '1.0.2', '133', 'cn');
    assert.match(cnUpdate.url, /^https:\/\/www\.modelscope\.cn\//);
    assert.deepEqual(cnUpdate.mirrors, [
      'https://github.com/pskishere/plip/releases/download/v1.1.0/Plip-mac-aarch64.app.tar.gz',
    ]);

    const officialUpdate = updateFor(published, 'darwin-aarch64', '1.0.2', '133', 'official');
    assert.match(officialUpdate.url, /^https:\/\/github\.com\//);
    assert.deepEqual(officialUpdate.mirrors, [
      'https://www.modelscope.cn/models/pskishere/plip-releases/resolve/master/Plip-mac-aarch64.app.tar.gz',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('translationModelsApi tries domestic mirror bases with safe redirects before GCS fallback', async t => {
  const calls = [];
  const server = createServer((req, res) => {
    translationModelsApi(req, res, () => {
      res.writeHead(404);
      res.end();
    }, {
      basePath: '/app',
      origin: 'https://plip.ycheung.cn',
      getMirrorBases: () => ['https://www.modelscope.cn/models/pskishere/plip-offline-models/resolve/master/bergamot/'],
      fetch: async (url) => {
        calls.push(url);
        if (url === 'https://www.modelscope.cn/models/pskishere/plip-offline-models/resolve/master/bergamot/db/models.json') {
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cdn-lfs-cn-1.modelscope.cn/bergamot/db/models.json' },
          });
        }
        if (url === 'https://cdn-lfs-cn-1.modelscope.cn/bergamot/db/models.json') {
          return new Response(JSON.stringify({ models: {} }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.endsWith('/exported/srcvocab.enzh.spm.gz')) {
          return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
        }
        return new Response('nope', { status: 502 });
      },
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address();

  const res = await fetch(`http://127.0.0.1:${port}/app/api/translation-models/db/models.json`, {
    headers: { origin: 'tauri://localhost' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'tauri://localhost');
  assert.deepEqual(await res.json(), { models: {} });
  assert.deepEqual(calls, [
    'https://www.modelscope.cn/models/pskishere/plip-offline-models/resolve/master/bergamot/db/models.json',
    'https://cdn-lfs-cn-1.modelscope.cn/bergamot/db/models.json',
  ]);

  const nestedRes = await fetch(
    `http://127.0.0.1:${port}/app/api/translation-models/models/en-zh/llmaat_finetune10M_qe8_f2_ByQcSxGXQRqGi-UTxYE43g/exported/srcvocab.enzh.spm.gz`,
  );
  assert.equal(nestedRes.status, 200);
  assert.equal((await nestedRes.arrayBuffer()).byteLength, 3);
  const badDoubleSlash = await fetch(`http://127.0.0.1:${port}/app/api/translation-models/models/en-zh/a//b.gz`);
  assert.equal(badDoubleSlash.status, 404);
  const badExt = await fetch(`http://127.0.0.1:${port}/app/api/translation-models/models/en-zh/a/b.bin`);
  assert.equal(badExt.status, 404);
});
