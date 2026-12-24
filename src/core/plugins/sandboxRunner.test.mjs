import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createPluginSandbox, dispatchHostRpc, isAllowedRpcMethod } from './sandboxRunner.ts';

function makeRpc(calls, overrides = {}) {
  return {
    http: {
      fetch: async (req) => {
        calls.push(['http.fetch', req.url]);
        return { status: 200, url: req.url, headers: {}, bodyText: '{}' };
      },
      ...overrides.http,
    },
    auth: {
      getSession: async () => ({ signedIn: true, label: 'a@b.c' }),
      saveSession: async (meta) => { calls.push(['auth.saveSession', meta.label]); },
      clearSession: async () => { calls.push(['auth.clearSession']); },
      openLogin: async () => { calls.push(['auth.openLogin']); return true; },
      hasCookies: async () => true,
      clearCookies: async () => { calls.push(['auth.clearCookies']); },
      ...overrides.auth,
    },
    storage: {
      get: async (key) => { calls.push(['storage.get', key]); return 'val'; },
      set: async (key, value) => { calls.push(['storage.set', key, value]); },
      remove: async (key) => { calls.push(['storage.remove', key]); },
      ...overrides.storage,
    },
    log: {
      info: (msg) => calls.push(['log.info', msg]),
      warn: (msg) => calls.push(['log.warn', msg]),
      error: (msg) => calls.push(['log.error', msg]),
      ...overrides.log,
    },
  };
}

/**
 * In-process VM worker executing the real `WORKER_BOOTSTRAP` code so tests verify
 * ambient global shadowing, RPC forwarding, error propagation, timeouts, and disposal.
 */
function createVmWorkerFactory() {
  return (bootstrapCode) => {
    const hostListeners = new Map();
    const workerListeners = new Map();
    let terminated = false;

    const addTo = (map, type, fn) => {
      if (!map.has(type)) map.set(type, []);
      map.get(type).push(fn);
    };
    const emitTo = (map, type, event) => {
      for (const fn of map.get(type) ?? []) fn(event);
    };

    const workerSelf = {
      fetch: () => 'ambient-fetch',
      XMLHttpRequest: class {},
      WebSocket: class {},
      EventSource: class {},
      importScripts: () => {},
      postMessage: (data) => {
        if (terminated) return;
        const cloned = structuredClone(data);
        queueMicrotask(() => {
          if (!terminated) emitTo(hostListeners, 'message', { data: cloned });
        });
      },
      addEventListener: (type, fn) => addTo(workerListeners, type, fn),
    };
    workerSelf.self = workerSelf;
    vm.runInNewContext(bootstrapCode, workerSelf);

    return {
      postMessage: (data) => {
        if (terminated) return;
        const cloned = structuredClone(data);
        queueMicrotask(() => {
          if (!terminated) emitTo(workerListeners, 'message', { data: cloned });
        });
      },
      terminate: () => {
        terminated = true;
      },
      addEventListener: (type, fn) => addTo(hostListeners, type, fn),
    };
  };
}

test('dispatchHostRpc allows all declared host methods and rejects unauthorized or missing ones', async () => {
  const calls = [];
  const rpc = makeRpc(calls);

  assert.equal(isAllowedRpcMethod('http.fetch'), true);
  assert.equal(isAllowedRpcMethod('auth.hasCookies'), true);
  assert.equal(isAllowedRpcMethod('tauri.invoke'), false);
  assert.equal(isAllowedRpcMethod('fs.readFile'), false);

  assert.equal((await dispatchHostRpc('http.fetch', { url: 'https://example.com' }, rpc)).status, 200);
  assert.deepEqual(await dispatchHostRpc('auth.getSession', {}, rpc), { signedIn: true, label: 'a@b.c' });
  await dispatchHostRpc('auth.saveSession', { label: 'u@x.y' }, rpc);
  await dispatchHostRpc('auth.clearSession', {}, rpc);
  assert.equal(await dispatchHostRpc('auth.openLogin', {}, rpc), true);
  assert.equal(await dispatchHostRpc('auth.hasCookies', {}, rpc), true);
  await dispatchHostRpc('auth.clearCookies', {}, rpc);
  assert.equal(await dispatchHostRpc('storage.get', { key: 'mirror' }, rpc), 'val');
  await dispatchHostRpc('storage.set', { key: 'mirror', value: '1lib.sk' }, rpc);
  await dispatchHostRpc('storage.remove', { key: 'mirror' }, rpc);
  await dispatchHostRpc('log.info', { message: 'i' }, rpc);
  await dispatchHostRpc('log.warn', { message: 'w' }, rpc);
  await dispatchHostRpc('log.error', { message: 'e' }, rpc);

  assert.deepEqual(calls, [
    ['http.fetch', 'https://example.com'],
    ['auth.saveSession', 'u@x.y'],
    ['auth.clearSession'],
    ['auth.openLogin'],
    ['auth.clearCookies'],
    ['storage.get', 'mirror'],
    ['storage.set', 'mirror', '1lib.sk'],
    ['storage.remove', 'mirror'],
    ['log.info', 'i'],
    ['log.warn', 'w'],
    ['log.error', 'e'],
  ]);

  const minimalRpc = makeRpc([], { auth: { openLogin: undefined, hasCookies: undefined, clearCookies: undefined } });
  assert.equal(await dispatchHostRpc('auth.hasCookies', {}, minimalRpc), false);
  await assert.rejects(() => dispatchHostRpc('auth.openLogin', {}, minimalRpc), /unavailable/);
  await assert.rejects(() => dispatchHostRpc('auth.clearCookies', {}, minimalRpc), /unavailable/);
  await assert.rejects(
    () => dispatchHostRpc('tauri.invoke', { cmd: 'db_delete_book' }, rpc),
    /rpc_method_not_allowed:tauri\.invoke/,
  );
});

test('createPluginSandbox shadows ambient network globals, bridges RPC, handles errors, timeouts, and disposal', async () => {
  const calls = [];
  const rpc = makeRpc(calls, {
    http: {
      fetch: async (req) => {
        calls.push(['http.fetch', req.url]);
        if (req.url.includes('/fail')) throw new Error('domain_not_allowed');
        return { status: 200, url: req.url, headers: {}, bodyText: '{"ok":true}' };
      },
    },
  });

  const entryCode = `
    module.exports = {
      inspectGlobals() {
        return {
          fetch: typeof self.fetch,
          xhr: typeof self.XMLHttpRequest,
          ws: typeof self.WebSocket,
          es: typeof self.EventSource,
          importScripts: typeof self.importScripts,
          hostFrozen: Object.isFrozen(host),
        };
      },
      async ping(url) {
        const res = await host.http.fetch({ url });
        return JSON.parse(res.bodyText);
      },
      never() {
        return new Promise(() => {});
      },
    };
  `;

  const sandbox = await createPluginSandbox(entryCode, rpc, {
    defaultTimeoutMs: 500,
    createWorker: createVmWorkerFactory(),
  });

  const globals = await sandbox.call('inspectGlobals');
  assert.deepEqual(globals, {
    fetch: 'undefined',
    xhr: 'undefined',
    ws: 'undefined',
    es: 'undefined',
    importScripts: 'undefined',
    hostFrozen: true,
  });

  assert.deepEqual(await sandbox.call('ping', 'https://example.com/ok'), { ok: true });
  await assert.rejects(() => sandbox.call('ping', 'https://evil.example/fail'), /domain_not_allowed/);
  await assert.rejects(() => sandbox.call('nonexistent'), /method_not_found/);
  await assert.rejects(() => sandbox.call('never', undefined, 15), /timeout/);

  const inflight = sandbox.call('never', undefined, 5_000);
  sandbox.dispose();
  await assert.rejects(() => inflight, /plugin_disposed/);
  await assert.rejects(() => sandbox.call('inspectGlobals'), /plugin_disposed/);
});

test('createPluginSandbox rejects syntax errors during init', async () => {
  await assert.rejects(
    () =>
      createPluginSandbox('function broken( {', makeRpc([]), {
        defaultTimeoutMs: 500,
        createWorker: createVmWorkerFactory(),
      }),
    /Unexpected|Syntax/i,
  );
});
