import test from 'node:test';
import assert from 'node:assert/strict';
import { dispatchHostRpc, isAllowedRpcMethod } from './sandboxRunner.ts';

test('dispatchHostRpc allows only declared narrow host methods', async () => {
  const calls = [];
  const rpc = {
    http: {
      fetch: async (req) => {
        calls.push(['http.fetch', req.url]);
        return { status: 200, url: req.url, headers: {}, bodyText: '{}' };
      },
    },
    auth: {
      getSession: async () => ({ signedIn: true, label: 'a@b.c' }),
      saveSession: async (meta) => { calls.push(['auth.saveSession', meta.label]); },
      clearSession: async () => { calls.push(['auth.clearSession']); },
    },
    storage: {
      get: async (key) => { calls.push(['storage.get', key]); return 'val'; },
      set: async (key, value) => { calls.push(['storage.set', key, value]); },
      remove: async (key) => { calls.push(['storage.remove', key]); },
    },
    log: {
      info: (msg) => calls.push(['log.info', msg]),
      warn: (msg) => calls.push(['log.warn', msg]),
      error: (msg) => calls.push(['log.error', msg]),
    },
  };

  assert.equal(isAllowedRpcMethod('http.fetch'), true);
  assert.equal(isAllowedRpcMethod('tauri.invoke'), false);
  assert.equal(isAllowedRpcMethod('fs.readFile'), false);

  const res = await dispatchHostRpc('http.fetch', { url: 'https://example.com' }, rpc);
  assert.equal(res.status, 200);
  assert.equal(await dispatchHostRpc('storage.get', { key: 'mirror' }, rpc), 'val');
  await dispatchHostRpc('log.info', { message: 'hello' }, rpc);
  assert.deepEqual(calls, [
    ['http.fetch', 'https://example.com'],
    ['storage.get', 'mirror'],
    ['log.info', 'hello'],
  ]);

  await assert.rejects(
    () => dispatchHostRpc('tauri.invoke', { cmd: 'db_delete_book' }, rpc),
    /rpc_method_not_allowed:tauri\.invoke/,
  );
});
