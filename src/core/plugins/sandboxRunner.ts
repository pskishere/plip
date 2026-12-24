import type { HostHttpRequest, HostRpcClient } from './sourceProtocol';

export interface HostRpcCall {
  id: number;
  method: string;
  params: unknown;
}

const ALLOWED_RPC_METHODS = new Set([
  'http.fetch',
  'auth.getSession',
  'auth.saveSession',
  'auth.clearSession',
  'auth.openLogin',
  'auth.hasCookies',
  'auth.clearCookies',
  'storage.get',
  'storage.set',
  'storage.remove',
  'log.info',
  'log.warn',
  'log.error',
]);

export function isAllowedRpcMethod(method: string): boolean {
  return ALLOWED_RPC_METHODS.has(method);
}

export async function dispatchHostRpc(
  method: string,
  params: unknown,
  rpc: HostRpcClient,
): Promise<unknown> {
  if (!isAllowedRpcMethod(method)) {
    throw new Error(`rpc_method_not_allowed:${method}`);
  }
  const arg = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;
  switch (method) {
    case 'http.fetch':
      return rpc.http.fetch(arg as unknown as HostHttpRequest);
    case 'auth.getSession':
      return rpc.auth.getSession();
    case 'auth.saveSession':
      return rpc.auth.saveSession({ label: typeof arg.label === 'string' ? arg.label : undefined });
    case 'auth.clearSession':
      return rpc.auth.clearSession();
    case 'auth.openLogin':
      if (!rpc.auth.openLogin) throw new Error('unavailable');
      return rpc.auth.openLogin();
    case 'auth.hasCookies':
      if (!rpc.auth.hasCookies) return false;
      return rpc.auth.hasCookies();
    case 'auth.clearCookies':
      if (!rpc.auth.clearCookies) throw new Error('unavailable');
      return rpc.auth.clearCookies();
    case 'storage.get':
      return rpc.storage.get(String(arg.key ?? ''));
    case 'storage.set':
      return rpc.storage.set(String(arg.key ?? ''), String(arg.value ?? ''));
    case 'storage.remove':
      return rpc.storage.remove(String(arg.key ?? ''));
    case 'log.info':
      rpc.log.info(String(arg.message ?? ''));
      return null;
    case 'log.warn':
      rpc.log.warn(String(arg.message ?? ''));
      return null;
    case 'log.error':
      rpc.log.error(String(arg.message ?? ''));
      return null;
    default:
      throw new Error(`rpc_method_not_allowed:${method}`);
  }
}

export interface PluginSandbox {
  call: <T = unknown>(method: string, params?: unknown, timeoutMs?: number) => Promise<T>;
  dispose: () => void;
}

const WORKER_BOOTSTRAP = `
'use strict';
(function () {
  const _post = self.postMessage.bind(self);
  const _pending = new Map();
  let _nextId = 1;

  // Defense-in-depth inside the Worker: disable direct ambient network globals
  // so source plugins talk strictly through the host RPC proxy.
  for (const name of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'importScripts']) {
    try {
      Object.defineProperty(self, name, { value: undefined, writable: false, configurable: false });
    } catch (_) {}
  }

  function _rpc(method, params) {
    return new Promise((resolve, reject) => {
      const id = _nextId++;
      _pending.set(id, { resolve, reject });
      _post({ kind: 'host-rpc', id, method, params });
    });
  }

  const host = Object.freeze({
    http: Object.freeze({ fetch: (req) => _rpc('http.fetch', req) }),
    auth: Object.freeze({
      getSession: () => _rpc('auth.getSession', {}),
      saveSession: (meta) => _rpc('auth.saveSession', meta || {}),
      clearSession: () => _rpc('auth.clearSession', {}),
      openLogin: () => _rpc('auth.openLogin', {}),
      hasCookies: () => _rpc('auth.hasCookies', {}),
      clearCookies: () => _rpc('auth.clearCookies', {}),
    }),
    storage: Object.freeze({
      get: (key) => _rpc('storage.get', { key }),
      set: (key, value) => _rpc('storage.set', { key, value }),
      remove: (key) => _rpc('storage.remove', { key }),
    }),
    log: Object.freeze({
      info: (message) => { void _rpc('log.info', { message }); },
      warn: (message) => { void _rpc('log.warn', { message }); },
      error: (message) => { void _rpc('log.error', { message }); },
    }),
  });

  self.host = host;
  let _plugin = null;

  self.addEventListener('message', async (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'host-rpc-result') {
      const waiter = _pending.get(msg.id);
      if (!waiter) return;
      _pending.delete(msg.id);
      if (msg.ok) waiter.resolve(msg.result);
      else waiter.reject(new Error(String(msg.error || 'unavailable')));
      return;
    }
    if (msg.kind === 'init') {
      try {
        const factory = new Function('host', 'module', 'exports', msg.code + '\\nreturn module.exports;');
        const mod = { exports: {} };
        _plugin = factory(host, mod, mod.exports);
        _post({ kind: 'init-result', ok: true });
      } catch (err) {
        _post({ kind: 'init-result', ok: false, error: err && err.message ? err.message : String(err) });
      }
      return;
    }
    if (msg.kind === 'plugin-call') {
      try {
        if (!_plugin || typeof _plugin[msg.method] !== 'function') {
          throw new Error('method_not_found');
        }
        const result = await _plugin[msg.method](msg.params);
        _post({ kind: 'plugin-call-result', id: msg.id, ok: true, result });
      } catch (err) {
        _post({ kind: 'plugin-call-result', id: msg.id, ok: false, error: err && err.message ? err.message : String(err) });
      }
    }
  });
})();
`;

export interface SandboxWorkerLike {
  postMessage: (message: unknown) => void;
  terminate: () => void;
  addEventListener: (type: string, listener: (event: { data?: unknown; message?: string }) => void) => void;
}

/**
 * Execute a `.plipx` plugin entry in a dedicated Web Worker with zero DOM or Tauri access.
 * Note: For untrusted third-party packages on native builds, pair with an embedded QuickJS
 * (rquickjs) runtime without std/os modules for OS-level isolation.
 */
export async function createPluginSandbox(
  entryCode: string,
  rpc: HostRpcClient,
  options?: {
    defaultTimeoutMs?: number;
    createWorker?: (bootstrapCode: string) => SandboxWorkerLike;
  },
): Promise<PluginSandbox> {
  const defaultTimeoutMs = options?.defaultTimeoutMs ?? 15_000;
  let worker: SandboxWorkerLike;
  if (options?.createWorker) {
    worker = options.createWorker(WORKER_BOOTSTRAP);
  } else {
    const blobUrl = URL.createObjectURL(new Blob([WORKER_BOOTSTRAP], { type: 'text/javascript' }));
    worker = new Worker(blobUrl, { name: 'plip-source-plugin' });
    URL.revokeObjectURL(blobUrl);
  }

  let nextCallId = 1;
  let disposed = false;
  const pendingCalls = new Map<number, {
    resolve: (value: unknown) => void;
    reject: (reason: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();

  const rejectAll = (reason: Error) => {
    for (const waiter of pendingCalls.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(reason);
    }
    pendingCalls.clear();
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    worker.terminate();
    rejectAll(new Error('plugin_disposed'));
  };

  const ready = new Promise<void>((resolve, reject) => {
    const initTimer = setTimeout(() => {
      dispose();
      reject(new Error('timeout'));
    }, defaultTimeoutMs);

    worker.addEventListener('message', (event) => {
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'init-result') {
        clearTimeout(initTimer);
        if (msg.ok) resolve();
        else {
          dispose();
          reject(new Error(String(msg.error ?? 'plugin_init_failed')));
        }
        return;
      }
      if (msg.kind === 'host-rpc') {
        const rpcId = Number(msg.id);
        void dispatchHostRpc(String(msg.method ?? ''), msg.params, rpc).then(
          (result) => {
            if (!disposed) worker.postMessage({ kind: 'host-rpc-result', id: rpcId, ok: true, result });
          },
          (error) => {
            if (!disposed) {
              worker.postMessage({
                kind: 'host-rpc-result',
                id: rpcId,
                ok: false,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          },
        );
        return;
      }
      if (msg.kind === 'plugin-call-result') {
        const callId = Number(msg.id);
        const waiter = pendingCalls.get(callId);
        if (!waiter) return;
        pendingCalls.delete(callId);
        clearTimeout(waiter.timer);
        if (msg.ok) waiter.resolve(msg.result);
        else waiter.reject(new Error(String(msg.error ?? 'unavailable')));
      }
    });

    worker.addEventListener('error', (event) => {
      clearTimeout(initTimer);
      const err = new Error(event.message || 'plugin_crashed');
      dispose();
      reject(err);
    });

    worker.postMessage({ kind: 'init', code: entryCode });
  });

  await ready;

  return {
    call<T = unknown>(method: string, params?: unknown, timeoutMs = defaultTimeoutMs): Promise<T> {
      if (disposed) return Promise.reject(new Error('plugin_disposed'));
      return new Promise<T>((resolve, reject) => {
        const id = nextCallId++;
        const timer = setTimeout(() => {
          pendingCalls.delete(id);
          reject(new Error('timeout'));
        }, timeoutMs);
        pendingCalls.set(id, {
          resolve: resolve as (value: unknown) => void,
          reject,
          timer,
        });
        worker.postMessage({ kind: 'plugin-call', id, method, params });
      });
    },
    dispose,
  };
}
