import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { translationModelsApi } from './translation-models.mjs';

test('translationModelsApi proxies Mozilla registry and model files while rejecting traversal and cross-origin', async () => {
  const fetched = [];
  const fakeFetch = async (url, init) => {
    fetched.push({ url, method: init?.method });
    if (url.endsWith('/db/models.json')) {
      const body = JSON.stringify({ models: { 'en-zh': [] } });
      return new Response(body, {
        status: 200,
        headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) },
      });
    }
    return new Response(new Uint8Array([0x1f, 0x8b, 0x08]), {
      status: 200,
      headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': '3' },
    });
  };

  const server = http.createServer((req, res) => {
    void translationModelsApi(req, res, () => {
      res.writeHead(404);
      res.end('Not found');
    }, {
      basePath: '/app',
      origin: 'https://plip.ycheung.cn',
      fetch: fakeFetch,
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const reg = await fetch(`${base}/app/api/translation-models/db/models.json`);
    assert.equal(reg.status, 200);
    assert.deepEqual(await reg.json(), { models: { 'en-zh': [] } });

    const model = await fetch(`${base}/app/api/translation-models/models/en-zh/model.enzh.intgemm.alphas.bin.gz`);
    assert.equal(model.status, 200);
    assert.equal(model.headers.get('content-encoding'), null);
    assert.deepEqual(Array.from(new Uint8Array(await model.arrayBuffer())), [0x1f, 0x8b, 0x08]);

    const traversal = await fetch(`${base}/app/api/translation-models/models/en-zh/..%2Fsecret.gz`);
    assert.equal(traversal.status, 404);

    const crossOrigin = await fetch(`${base}/app/api/translation-models/db/models.json`, {
      headers: { Origin: 'https://evil.example' },
    });
    assert.equal(crossOrigin.status, 403);

    assert.equal(fetched.length, 2);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
