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
  'settings.get',
  'settings.getAll',
  'settings.hasSecret',
  'log.info',
  'log.warn',
  'log.error',
]);

export function isAllowedRpcMethod(method: string): boolean {
  return ALLOWED_RPC_METHODS.has(method);
}

/**
 * `import()` / `import.meta` are syntax, so the Worker cannot shadow them like ambient
 * globals. With the app CSP disabled they would let a plugin load arbitrary remote URLs
 * and bypass `manifest.domains`. Reject them statically; runtime code construction
 * (`eval` / `Function` / string timers) is locked down inside the Worker so the check
 * cannot be evaded by assembling source at runtime. Single-dot property access such as
 * `obj.import(` stays allowed, while spread syntax (`...import(`), all ECMAScript line
 * terminators (`\n`, `\r`, `\u2028`, `\u2029`), and Annex B HTML comments (`<!--`, `-->`)
 * are strictly caught. Mirrors `has_forbidden_import_syntax` in `src-tauri/src/plugin_host.rs`.
 */
const LINE_TERMINATORS = new Set(['\n', '\r', '\u2028', '\u2029']);

function isAsciiIdentChar(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 48 && code <= 57)
    || (code >= 65 && code <= 90)
    || (code >= 97 && code <= 122)
    || code === 95
    || code === 36
  );
}

function skipToLineTerminator(code: string, start: number): number {
  let j = start;
  while (j < code.length) {
    const ch = code[j]!;
    j += 1;
    if (LINE_TERMINATORS.has(ch)) break;
  }
  return j;
}

export function findForbiddenPluginSyntax(code: string): 'dynamic_import' | null {
  const needle = 'import';
  let i = 0;
  while (i + needle.length < code.length) {
    const idx = code.indexOf(needle, i);
    if (idx < 0 || idx + needle.length >= code.length) return null;
    const prev = idx > 0 ? code[idx - 1]! : '';
    const isSingleDotProperty = prev === '.' && (idx < 2 || code[idx - 2] !== '.');
    const boundaryOk = idx === 0 || (!isAsciiIdentChar(prev) && !isSingleDotProperty);
    if (boundaryOk) {
      let j = idx + needle.length;
      while (j < code.length) {
        while (j < code.length && /\s/.test(code[j]!)) j += 1;
        if (code.startsWith('/*', j)) {
          const end = code.indexOf('*/', j + 2);
          if (end < 0) {
            j = code.length;
            break;
          }
          j = end + 2;
          continue;
        }
        if (code.startsWith('//', j)) {
          j = skipToLineTerminator(code, j + 2);
          continue;
        }
        if (code.startsWith('<!--', j)) {
          j = skipToLineTerminator(code, j + 4);
          continue;
        }
        if (code.startsWith('-->', j)) {
          j = skipToLineTerminator(code, j + 3);
          continue;
        }
        break;
      }
      if (j < code.length && (code[j] === '(' || code[j] === '.')) {
        return 'dynamic_import';
      }
    }
    i = idx + 1;
  }
  return null;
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
    case 'auth.saveSession': {
      const origins = Array.isArray(arg.origins)
        ? arg.origins.filter((item): item is string => typeof item === 'string')
        : undefined;
      const toStringRecord = (raw: unknown): Record<string, string> | undefined => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
          if (typeof v === 'string') out[k] = v;
        }
        return Object.keys(out).length ? out : undefined;
      };
      return rpc.auth.saveSession({
        label: typeof arg.label === 'string' ? arg.label : undefined,
        ...(origins?.length ? { origins } : {}),
        ...(toStringRecord(arg.cookies) ? { cookies: toStringRecord(arg.cookies) } : {}),
        ...(toStringRecord(arg.headers) ? { headers: toStringRecord(arg.headers) } : {}),
      });
    }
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
    case 'settings.get':
      if (!rpc.settings) return null;
      return rpc.settings.get(String(arg.key ?? ''));
    case 'settings.getAll':
      if (!rpc.settings) return {};
      return rpc.settings.getAll();
    case 'settings.hasSecret':
      if (!rpc.settings) return false;
      return rpc.settings.hasSecret(String(arg.key ?? ''));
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
  readonly methods: ReadonlySet<string>;
  hasMethod: (name: string) => boolean;
  call: <T = unknown>(method: string, params?: unknown, timeoutMs?: number) => Promise<T>;
  dispose: () => void;
}

const WORKER_BOOTSTRAP = `
'use strict';
(function () {
  const _post = self.postMessage.bind(self);
  const _pending = new Map();
  let _nextId = 1;

  // Defense-in-depth inside the Worker: disable direct ambient network, worker,
  // and storage globals (including configurable prototype properties) so source
  // plugins talk strictly through the host RPC proxy.
  const _blockedGlobals = [
    'fetch',
    'XMLHttpRequest',
    'WebSocket',
    'EventSource',
    'importScripts',
    'Worker',
    'SharedWorker',
    'BroadcastChannel',
    'caches',
    'indexedDB',
    'WebTransport',
    'WebSocketStream',
    'RTCPeerConnection',
    'fetchLater',
  ];
  for (const name of _blockedGlobals) {
    try {
      Object.defineProperty(self, name, { value: undefined, writable: false, configurable: false });
    } catch (_) {}
  }
  try {
    let _proto = Object.getPrototypeOf(self);
    while (_proto && _proto !== Object.prototype) {
      for (const name of _blockedGlobals) {
        try {
          const desc = Object.getOwnPropertyDescriptor(_proto, name);
          if (desc && desc.configurable) {
            Object.defineProperty(_proto, name, { value: undefined, writable: false, configurable: false });
          }
        } catch (_) {}
      }
      _proto = Object.getPrototypeOf(_proto);
    }
  } catch (_) {}
  try {
    if (typeof navigator !== 'undefined' && navigator) {
      const _blockedNavProps = ['sendBeacon', 'storage', 'locks'];
      for (const prop of _blockedNavProps) {
        try {
          Object.defineProperty(navigator, prop, { value: undefined, writable: false, configurable: false });
        } catch (_) {}
      }
      let _navProto = Object.getPrototypeOf(navigator);
      while (_navProto && _navProto !== Object.prototype) {
        for (const prop of _blockedNavProps) {
          try {
            const desc = Object.getOwnPropertyDescriptor(_navProto, prop);
            if (desc && desc.configurable) {
              Object.defineProperty(_navProto, prop, { value: undefined, writable: false, configurable: false });
            }
          } catch (_) {}
        }
        _navProto = Object.getPrototypeOf(_navProto);
      }
    }
  } catch (_) {}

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
    settings: Object.freeze({
      get: (key) => _rpc('settings.get', { key }),
      getAll: () => _rpc('settings.getAll', {}),
      hasSecret: (key) => _rpc('settings.hasSecret', { key }),
    }),
    log: Object.freeze({
      info: (message) => { void _rpc('log.info', { message }); },
      warn: (message) => { void _rpc('log.warn', { message }); },
      error: (message) => { void _rpc('log.error', { message }); },
    }),
  });

  self.host = host;
  let _plugin = null;

  // Lock down runtime code construction once the plugin factory is compiled, so plugin
  // code cannot rebuild forbidden syntax (e.g. dynamic import()) from strings.
  function _lockCodeConstruction() {
    const _ctorSamples = [
      function () {},
      async function () {},
      function* () {},
      async function* () {},
    ];
    for (const sample of _ctorSamples) {
      try {
        Object.defineProperty(Object.getPrototypeOf(sample), 'constructor', {
          value: undefined, writable: false, configurable: false,
        });
      } catch (_) {}
    }
    for (const name of ['eval', 'Function']) {
      try {
        Object.defineProperty(self, name, { value: undefined, writable: false, configurable: false });
      } catch (_) {}
    }
    for (const name of ['setTimeout', 'setInterval']) {
      const original = self[name];
      if (typeof original !== 'function') continue;
      const guarded = function (handler, ...rest) {
        if (typeof handler !== 'function') throw new Error('string_timer_blocked');
        return original.call(self, handler, ...rest);
      };
      try {
        Object.defineProperty(self, name, { value: guarded, writable: false, configurable: false });
      } catch (_) {}
    }
  }

  let _embeddedFactory = null;
  self.__plipRegisterFactory = (fn) => {
    if (_embeddedFactory === null && typeof fn === 'function') {
      _embeddedFactory = fn;
      _lockCodeConstruction();
    }
    try { delete self.__plipRegisterFactory; } catch (_) {}
  };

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
    if (msg.kind === 'ping') {
      // Answered only when the event loop is free: a CPU-bound plugin cannot reply.
      _post({ kind: 'pong', id: msg.id });
      return;
    }
    if (msg.kind === 'init') {
      try {
        if (_plugin) throw new Error('plugin_already_initialized');
        const factory = typeof _embeddedFactory === 'function'
          ? _embeddedFactory
          : new Function('host', 'module', 'exports', msg.code + '\\nreturn module.exports;');
        _lockCodeConstruction();
        const mod = { exports: {} };
        _plugin = factory(host, mod, mod.exports);
        const methods = Object.keys(_plugin || {}).filter((k) => typeof _plugin[k] === 'function');
        _post({ kind: 'init-result', ok: true, methods });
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
    onCrash?: (error: Error) => void;
    /**
     * After a call times out, how long the Worker gets to answer a liveness ping before it
     * is treated as hung (e.g. an infinite loop) and terminated. Defaults to 1s.
     */
    hangProbeMs?: number;
  },
): Promise<PluginSandbox> {
  const defaultTimeoutMs = options?.defaultTimeoutMs ?? 15_000;
  const hangProbeMs = options?.hangProbeMs ?? 1_000;
  if (findForbiddenPluginSyntax(entryCode)) {
    throw new Error('plugin_forbidden_syntax');
  }
  let blobUrl: string | null = null;
  const revokeBlob = () => {
    if (!blobUrl) return;
    const url = blobUrl;
    blobUrl = null;
    try {
      URL.revokeObjectURL(url);
    } catch {
      // Ignore revoke errors in constrained webviews.
    }
  };

  let worker: SandboxWorkerLike;
  if (options?.createWorker) {
    worker = options.createWorker(WORKER_BOOTSTRAP);
  } else {
    // Run WORKER_BOOTSTRAP first so ambient network/storage globals are shadowed
    // before any plugin code is evaluated, then register the statically parsed
    // factory so strict Web CSP (`worker-src 'self' blob:` without `'unsafe-eval'`)
    // never blocks compilation with EvalError on `new Function(...)`.
    const embeddedScript = [
      WORKER_BOOTSTRAP,
      'self.__plipRegisterFactory(function (host, module, exports) {',
      entryCode,
      '\nreturn module.exports;',
      '});',
    ].join('\n');
    // Keep the Blob URL alive until worker bootstrap finishes (`init-result`),
    // fails (`error`), or is disposed — revoking synchronously after `new Worker`
    // races with async script loading in WKWebView (macOS / iOS).
    blobUrl = URL.createObjectURL(new Blob([embeddedScript], { type: 'text/javascript' }));
    try {
      worker = new Worker(blobUrl, { name: 'plip-source-plugin' });
    } catch (error) {
      revokeBlob();
      throw error;
    }
  }

  let nextCallId = 1;
  let initialized = false;
  let disposed = false;
  const exportedMethods = new Set<string>();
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

  const terminate = (reason: Error) => {
    if (disposed) return;
    disposed = true;
    if (pendingProbe) {
      clearTimeout(pendingProbe.timer);
      pendingProbe = null;
    }
    revokeBlob();
    worker.terminate();
    rejectAll(reason);
  };

  const dispose = () => {
    terminate(new Error('plugin_disposed'));
  };

  // Liveness probe: a timed-out call may just be waiting on slow host I/O (keep the
  // Worker), or the plugin may be spinning the CPU (terminate it right away instead of
  // letting it burn until the circuit breaker trips).
  let nextPingId = 1;
  let pendingProbe: { id: number; timer: ReturnType<typeof setTimeout> } | null = null;
  const probeLiveness = () => {
    if (disposed || pendingProbe) return;
    const id = nextPingId++;
    const timer = setTimeout(() => {
      if (pendingProbe?.id !== id) return;
      pendingProbe = null;
      if (disposed) return;
      const hung = new Error('plugin_hung');
      terminate(hung);
      options?.onCrash?.(hung);
    }, hangProbeMs);
    pendingProbe = { id, timer };
    worker.postMessage({ kind: 'ping', id });
  };

  const ready = new Promise<void>((resolve, reject) => {
    const initTimer = setTimeout(() => {
      terminate(new Error('timeout'));
      reject(new Error('timeout'));
    }, defaultTimeoutMs);

    worker.addEventListener('message', (event) => {
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== 'object') return;
      if (msg.kind === 'init-result') {
        clearTimeout(initTimer);
        revokeBlob();
        if (msg.ok) {
          initialized = true;
          if (Array.isArray(msg.methods)) {
            for (const name of msg.methods) {
              if (typeof name === 'string') exportedMethods.add(name);
            }
          }
          resolve();
        } else {
          const initError = new Error(String(msg.error ?? 'plugin_init_failed'));
          terminate(initError);
          reject(initError);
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
      if (msg.kind === 'pong') {
        if (pendingProbe && pendingProbe.id === Number(msg.id)) {
          clearTimeout(pendingProbe.timer);
          pendingProbe = null;
        }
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
      revokeBlob();
      if (disposed) return;
      const crashErr = new Error(event.message || 'plugin_crashed');
      if (!initialized) {
        terminate(crashErr);
        reject(crashErr);
        return;
      }
      terminate(new Error('plugin_crashed'));
      options?.onCrash?.(crashErr);
    });

    worker.postMessage({ kind: 'init', code: entryCode });
  });

  await ready;

  const methods: ReadonlySet<string> = new Set(exportedMethods);

  return {
    methods,
    hasMethod(name: string): boolean {
      return methods.has(name);
    },
    call<T = unknown>(method: string, params?: unknown, timeoutMs = defaultTimeoutMs): Promise<T> {
      if (disposed) return Promise.reject(new Error('plugin_disposed'));
      return new Promise<T>((resolve, reject) => {
        const id = nextCallId++;
        const timer = setTimeout(() => {
          pendingCalls.delete(id);
          reject(new Error('timeout'));
          probeLiveness();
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
