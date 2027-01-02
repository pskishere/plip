import type { HostHttpRequest, HostRpcClient } from './sourceProtocol';
import { canAutoLoadSesLockdown, loadSesLockdownSource } from './sesLockdownLoader';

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

export interface PluginSandboxIsolation {
  readonly sesLockedDown: boolean;
  readonly compartmentIsolated: boolean;
}

export interface PluginSandbox {
  readonly methods: ReadonlySet<string>;
  readonly isolation: PluginSandboxIsolation;
  hasMethod: (name: string) => boolean;
  call: <T = unknown>(method: string, params?: unknown, timeoutMs?: number) => Promise<T>;
  dispose: () => void;
}

const WORKER_BOOTSTRAP = `
'use strict';
(function () {
  'use strict';
  const _post = self.postMessage.bind(self);
  const _rawSetTimeout = typeof self.setTimeout === 'function' ? self.setTimeout.bind(self) : null;
  const _rawClearTimeout = typeof self.clearTimeout === 'function' ? self.clearTimeout.bind(self) : null;
  const _rawSetInterval = typeof self.setInterval === 'function' ? self.setInterval.bind(self) : null;
  const _rawClearInterval = typeof self.clearInterval === 'function' ? self.clearInterval.bind(self) : null;
  const _rawAtob = typeof self.atob === 'function' ? self.atob.bind(self) : null;
  const _rawBtoa = typeof self.btoa === 'function' ? self.btoa.bind(self) : null;
  const _rawStructuredClone = typeof self.structuredClone === 'function' ? self.structuredClone.bind(self) : null;
  const _AbortController = typeof self.AbortController === 'function' ? self.AbortController : undefined;
  const _AbortSignal = typeof self.AbortSignal === 'function' ? self.AbortSignal : undefined;
  const _DOMException = typeof self.DOMException === 'function' ? self.DOMException : undefined;

  const _safeSetTimeout = _rawSetTimeout
    ? function setTimeout(handler, ...rest) {
        if (typeof handler !== 'function') throw new Error('string_timer_blocked');
        return _rawSetTimeout(handler, ...rest);
      }
    : undefined;
  const _safeClearTimeout = _rawClearTimeout
    ? function clearTimeout(id) {
        return _rawClearTimeout(id);
      }
    : undefined;
  const _safeSetInterval = _rawSetInterval
    ? function setInterval(handler, ...rest) {
        if (typeof handler !== 'function') throw new Error('string_timer_blocked');
        return _rawSetInterval(handler, ...rest);
      }
    : undefined;
  const _safeClearInterval = _rawClearInterval
    ? function clearInterval(id) {
        return _rawClearInterval(id);
      }
    : undefined;
  const _safeAtob = _rawAtob
    ? function atob(data) {
        return _rawAtob(data);
      }
    : undefined;
  const _safeBtoa = _rawBtoa
    ? function btoa(data) {
        return _rawBtoa(data);
      }
    : undefined;
  const _safeStructuredClone = _rawStructuredClone
    ? function structuredClone(value, options) {
        return options === undefined ? _rawStructuredClone(value) : _rawStructuredClone(value, options);
      }
    : undefined;

  const _pending = new Map();
  let _nextId = 1;
  let _plugin = null;
  let _embeddedFactory = null;
  let _codeLocked = false;
  let _sesLockedDown = false;
  let _compartmentIsolated = false;
  let _Compartment = null;
  let _harden = null;

  function _rpc(method, params) {
    return new Promise((resolve, reject) => {
      const id = _nextId++;
      _pending.set(id, { resolve, reject });
      _post({ kind: 'host-rpc', id, method, params });
    });
  }

  function _formatConsoleArg(arg) {
    if (typeof arg === 'string') return arg;
    if (arg instanceof Error) return arg.message || String(arg);
    try {
      return JSON.stringify(arg);
    } catch (_) {
      return String(arg);
    }
  }

  function _formatConsoleArgs(args) {
    return args.map(_formatConsoleArg).join(' ');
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
      info: (message) => { _rpc('log.info', { message }).catch(() => {}); },
      warn: (message) => { _rpc('log.warn', { message }).catch(() => {}); },
      error: (message) => { _rpc('log.error', { message }).catch(() => {}); },
    }),
  });

  const _safeConsole = Object.freeze({
    log: (...args) => { _rpc('log.info', { message: _formatConsoleArgs(args) }).catch(() => {}); },
    info: (...args) => { _rpc('log.info', { message: _formatConsoleArgs(args) }).catch(() => {}); },
    debug: (...args) => { _rpc('log.info', { message: _formatConsoleArgs(args) }).catch(() => {}); },
    warn: (...args) => { _rpc('log.warn', { message: _formatConsoleArgs(args) }).catch(() => {}); },
    error: (...args) => { _rpc('log.error', { message: _formatConsoleArgs(args) }).catch(() => {}); },
  });

  self.host = host;

  // Lock down runtime code construction once the plugin factory is compiled, so plugin
  // code cannot rebuild forbidden syntax (e.g. dynamic import()) from strings.
  function _lockCodeConstruction() {
    if (_codeLocked) return;
    _codeLocked = true;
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
    for (const name of ['eval', 'Function', 'Compartment', 'lockdown', 'repairIntrinsics', 'hardenIntrinsics']) {
      try {
        Object.defineProperty(self, name, { value: undefined, writable: false, configurable: false });
      } catch (_) {}
    }
    if (_safeSetTimeout) {
      try {
        Object.defineProperty(self, 'setTimeout', { value: _safeSetTimeout, writable: false, configurable: false });
      } catch (_) {}
    }
    if (_safeSetInterval) {
      try {
        Object.defineProperty(self, 'setInterval', { value: _safeSetInterval, writable: false, configurable: false });
      } catch (_) {}
    }
  }

  self.__plipRegisterFactory = (fn) => {
    if (_embeddedFactory === null && typeof fn === 'function') {
      _embeddedFactory = fn;
      _lockCodeConstruction();
    }
    try { delete self.__plipRegisterFactory; } catch (_) {}
  };

  // WHATWG constructors that SES 2.4+ treats as permitted intrinsics. In a real
  // Web Worker they belong to the Worker realm so lockdown() tames and freezes
  // them natively. In Node vm.runInNewContext tests they may come from the outer
  // Node realm, whose Function.prototype differs from the VM realm; stash them
  // before lockdown() and wrap them into powerless same-realm shims afterwards.
  const _crossRealmWhatwg = Object.create(null);
  const _whatwgFallbacks = Object.create(null);

  function _buildCompartmentEndowments(mod) {
    const endowments = {
      host,
      module: mod,
      exports: mod.exports,
      console: _safeConsole,
    };
    if (_safeAtob) endowments.atob = _safeAtob;
    if (_safeBtoa) endowments.btoa = _safeBtoa;
    if (_safeSetTimeout) endowments.setTimeout = _safeSetTimeout;
    if (_safeClearTimeout) endowments.clearTimeout = _safeClearTimeout;
    if (_safeSetInterval) endowments.setInterval = _safeSetInterval;
    if (_safeClearInterval) endowments.clearInterval = _safeClearInterval;
    if (_AbortController) endowments.AbortController = _AbortController;
    if (_AbortSignal) endowments.AbortSignal = _AbortSignal;
    if (_DOMException) endowments.DOMException = _DOMException;
    if (_safeStructuredClone) endowments.structuredClone = _safeStructuredClone;
    return endowments;
  }

  function _ensureWhatwgOnCompartment(target) {
    for (const name of ['URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder']) {
      if (typeof target[name] === 'function') continue;
      const fallback = _whatwgFallbacks[name] || (typeof self[name] === 'function' ? self[name] : null);
      if (fallback) {
        try {
          target[name] = fallback;
        } catch (_) {}
      }
    }
  }

  // Register the single internal message listener FIRST, before locking down
  // Worker messaging globals on self and its prototype chain.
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
        const mod = { exports: {} };
        const sourceCode = typeof msg.code === 'string' && msg.code.length > 0 ? msg.code : null;

        if (_sesLockedDown && typeof _Compartment === 'function' && sourceCode !== null) {
          try {
            const endowments = _buildCompartmentEndowments(mod);
            const compartment = new _Compartment(endowments);
            // Block runtime code construction and SES control handles inside the
            // plugin Compartment so plugins cannot assemble dynamic import() or
            // spawn nested evaluators.
            for (const name of ['eval', 'Function', 'lockdown', 'Compartment']) {
              try {
                Object.defineProperty(compartment.globalThis, name, {
                  value: undefined,
                  writable: false,
                  configurable: false,
                });
              } catch (_) {}
            }
            _ensureWhatwgOnCompartment(compartment.globalThis);
            const factory = compartment.evaluate(
              '(function (host, module, exports) {\\n"use strict";\\n' + sourceCode + '\\nreturn module.exports;\\n})',
            );
            _lockCodeConstruction();
            _plugin = factory(host, mod, mod.exports);
            _compartmentIsolated = true;
          } catch (compartmentErr) {
            // Only fall back to the statically parsed embedded factory when strict CSP
            // disallows string code evaluation (EvalError). Real plugin SyntaxError or
            // runtime errors must propagate and fail initialization.
            const isCspEvalError =
              compartmentErr instanceof EvalError
              || (compartmentErr && compartmentErr.name === 'EvalError');
            if (isCspEvalError && typeof _embeddedFactory === 'function') {
              _lockCodeConstruction();
              _plugin = _embeddedFactory(host, mod, mod.exports);
              _compartmentIsolated = false;
            } else {
              throw compartmentErr;
            }
          }
        } else {
          const factory = typeof _embeddedFactory === 'function'
            ? _embeddedFactory
            : new Function('host', 'module', 'exports', (msg.code || '') + '\\nreturn module.exports;');
          _lockCodeConstruction();
          _plugin = factory(host, mod, mod.exports);
          _compartmentIsolated = false;
        }

        const methods = Object.keys(_plugin || {}).filter((k) => typeof _plugin[k] === 'function');
        _post({
          kind: 'init-result',
          ok: true,
          methods,
          sesLockedDown: _sesLockedDown,
          compartmentIsolated: _compartmentIsolated,
        });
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

  // Defense-in-depth inside the Worker: disable direct ambient network, worker,
  // storage, and worker messaging globals (including configurable prototype
  // properties) so source plugins talk strictly through the host RPC proxy and
  // cannot spoof host protocol frames or intercept worker messages.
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
    'postMessage',
    'addEventListener',
    'removeEventListener',
    'dispatchEvent',
    'onmessage',
    'onmessageerror',
    'close',
  ];
  for (const name of _blockedGlobals) {
    try {
      Object.defineProperty(self, name, { value: undefined, writable: false, configurable: false });
    } catch (_) {
      try {
        self[name] = undefined;
      } catch (_) {}
    }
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
        } catch (_) {
          try {
            navigator[prop] = undefined;
          } catch (_) {}
        }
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

  // Engage Agoric SES lockdown inside this isolated Worker realm (never in the
  // main UI/host realm): freezes all ECMAScript primordials, removes ambient URL
  // blob authority, and hardens the host capability bridge.
  if (typeof lockdown === 'function') {
    for (const name of ['URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder']) {
      const val = self[name];
      if (typeof val === 'function' && Object.getPrototypeOf(val) !== Function.prototype) {
        _crossRealmWhatwg[name] = val;
        try { delete self[name]; } catch (_) {}
      }
    }
    try {
      lockdown({
        errorTaming: 'safe',
        stackFiltering: 'concise',
        overrideTaming: 'moderate',
        consoleTaming: 'unsafe',
        domainTaming: 'safe',
        reporting: 'none',
        urlBlobTaming: 'remove',
      });
      _sesLockedDown = true;
      _Compartment = typeof Compartment === 'function' ? Compartment : null;
      _harden = typeof harden === 'function' ? harden : null;
    } catch (_) {
      _sesLockedDown = false;
      for (const name of Object.keys(_crossRealmWhatwg)) {
        try { self[name] = _crossRealmWhatwg[name]; } catch (_) {}
      }
    }
  }

  if (_sesLockedDown && _harden) {
    try {
      _harden(host);
      _harden(_safeConsole);
      if (_safeSetTimeout) _harden(_safeSetTimeout);
      if (_safeClearTimeout) _harden(_safeClearTimeout);
      if (_safeSetInterval) _harden(_safeSetInterval);
      if (_safeClearInterval) _harden(_safeClearInterval);
      if (_safeAtob) _harden(_safeAtob);
      if (_safeBtoa) _harden(_safeBtoa);
      if (_safeStructuredClone) _harden(_safeStructuredClone);
    } catch (_) {}

    // Wrap any cross-realm WHATWG constructors stashed before lockdown() into
    // powerless same-realm shims (omitting URL.createObjectURL / revokeObjectURL)
    // without touching outer host-realm prototypes.
    if (_crossRealmWhatwg.URL) {
      const RawURL = _crossRealmWhatwg.URL;
      const SafeURL = function URL(input, base) {
        return base === undefined ? new RawURL(input) : new RawURL(input, base);
      };
      if (typeof RawURL.parse === 'function') {
        SafeURL.parse = function parse(input, base) {
          return base === undefined ? RawURL.parse(input) : RawURL.parse(input, base);
        };
      }
      if (typeof RawURL.canParse === 'function') {
        SafeURL.canParse = function canParse(input, base) {
          return base === undefined ? RawURL.canParse(input) : RawURL.canParse(input, base);
        };
      }
      _whatwgFallbacks.URL = _harden(SafeURL);
    }
    if (_crossRealmWhatwg.URLSearchParams) {
      const RawUSP = _crossRealmWhatwg.URLSearchParams;
      _whatwgFallbacks.URLSearchParams = _harden(function URLSearchParams(init) {
        return init === undefined ? new RawUSP() : new RawUSP(init);
      });
    }
    if (_crossRealmWhatwg.TextEncoder) {
      const RawTE = _crossRealmWhatwg.TextEncoder;
      _whatwgFallbacks.TextEncoder = _harden(function TextEncoder() {
        return new RawTE();
      });
    }
    if (_crossRealmWhatwg.TextDecoder) {
      const RawTD = _crossRealmWhatwg.TextDecoder;
      _whatwgFallbacks.TextDecoder = _harden(function TextDecoder(label, options) {
        return label === undefined
          ? new RawTD()
          : options === undefined
            ? new RawTD(label)
            : new RawTD(label, options);
      });
    }
    for (const name of Object.keys(_whatwgFallbacks)) {
      if (typeof self[name] !== 'function') {
        try { self[name] = _whatwgFallbacks[name]; } catch (_) {}
      }
    }
  }
})();
`;

interface SandboxWorkerLike {
  postMessage: (message: unknown) => void;
  terminate: () => void;
  addEventListener: (type: string, listener: (event: { data?: unknown; message?: string }) => void) => void;
}

const LOG_RPC_METHODS = new Set(['log.info', 'log.warn', 'log.error']);
const RPC_RATE_WINDOW_MS = 60_000;
const DEFAULT_MAX_RPC_CALLS_PER_MINUTE = 120;
const DEFAULT_MAX_CONCURRENT_RPC = 8;
const DEFAULT_MAX_RPC_PAYLOAD_CHARS = 5 * 1024 * 1024;

function exceedsPayloadChars(value: unknown, maxChars: number): boolean {
  let total = 0;
  const visit = (node: unknown, depth: number): boolean => {
    if (node == null || depth > 32) return false;
    if (typeof node === 'string') {
      total += node.length;
      return total > maxChars;
    }
    if (typeof node !== 'object') return false;
    if (ArrayBuffer.isView(node)) {
      total += node.byteLength;
      return total > maxChars;
    }
    if (node instanceof ArrayBuffer) {
      total += node.byteLength;
      return total > maxChars;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        if (visit(node[i], depth + 1)) return true;
      }
      return false;
    }
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (depth > 0) {
        total += k.length;
        if (total > maxChars) return true;
      }
      if (visit(v, depth + 1)) return true;
    }
    return false;
  };
  return visit(value, 0);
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
    /** Sliding-window 60s cap on host RPC calls from the Worker. Defaults to 120; 0 disables. */
    maxRpcCallsPerMinute?: number;
    /** Maximum concurrent in-flight non-log host RPC calls. Defaults to 8; 0 disables. */
    maxConcurrentRpc?: number;
    /** Maximum total character/byte size for RPC payloads (e.g. body/storage). Defaults to 5 MiB; 0 disables. */
    maxRpcPayloadChars?: number;
    /** Optional clock override for deterministic RPC quota testing. */
    now?: () => number;
    /**
     * Optional Agoric SES lockdown UMD bundle source to prepend before Worker
     * bootstrap:
     * - `undefined` (default): lazily loads SES in real browser Blob Workers
     *   (omitted in `app-store` builds and custom `createWorker` test factories).
     * - `null`: disables SES loading and falls back to Worker-level hardening.
     * - `string`: prepends that SES lockdown script before `WORKER_BOOTSTRAP`.
     */
    sesLockdownSource?: string | null;
  },
): Promise<PluginSandbox> {
  const defaultTimeoutMs = options?.defaultTimeoutMs ?? 15_000;
  const hangProbeMs = options?.hangProbeMs ?? 1_000;
  const maxRpcCallsPerMinute = options?.maxRpcCallsPerMinute ?? DEFAULT_MAX_RPC_CALLS_PER_MINUTE;
  const maxConcurrentRpc = options?.maxConcurrentRpc ?? DEFAULT_MAX_CONCURRENT_RPC;
  const maxRpcPayloadChars = options?.maxRpcPayloadChars ?? DEFAULT_MAX_RPC_PAYLOAD_CHARS;
  const now = options?.now ?? Date.now;
  if (findForbiddenPluginSyntax(entryCode)) {
    throw new Error('plugin_forbidden_syntax');
  }

  let sesSource: string | null;
  if (options?.sesLockdownSource !== undefined) {
    sesSource = typeof options.sesLockdownSource === 'string' && options.sesLockdownSource.length > 0
      ? options.sesLockdownSource
      : null;
  } else if (options?.createWorker) {
    sesSource = null;
  } else if (canAutoLoadSesLockdown()) {
    sesSource = await loadSesLockdownSource();
  } else {
    sesSource = null;
  }

  const bootstrapScript = sesSource
    ? `${sesSource};\n${WORKER_BOOTSTRAP}`
    : WORKER_BOOTSTRAP;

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
    worker = options.createWorker(bootstrapScript);
  } else {
    // Run SES lockdown (when available) + WORKER_BOOTSTRAP first so intrinsics are
    // frozen and ambient network/storage globals are shadowed before any plugin code
    // is evaluated, then register the statically parsed factory so strict Web CSP
    // (`worker-src 'self' blob:` without `'unsafe-eval'`) can still fall back cleanly
    // without failing with EvalError on `Compartment.evaluate` / `new Function`.
    const embeddedScript = [
      bootstrapScript,
      'self.__plipRegisterFactory(function (host, module, exports) {',
      "'use strict';",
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
  let sesLockedDown = false;
  let compartmentIsolated = false;
  let inFlightRpc = 0;
  const rpcTimestamps: number[] = [];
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
          sesLockedDown = msg.sesLockedDown === true;
          compartmentIsolated = msg.compartmentIsolated === true;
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
        const rpcMethod = String(msg.method ?? '');
        const isLogRpc = LOG_RPC_METHODS.has(rpcMethod);

        if (!isLogRpc && maxConcurrentRpc > 0 && inFlightRpc >= maxConcurrentRpc) {
          if (!disposed) {
            worker.postMessage({
              kind: 'host-rpc-result',
              id: rpcId,
              ok: false,
              error: 'rpc_concurrency_exceeded',
            });
          }
          return;
        }

        if (maxRpcCallsPerMinute > 0) {
          const current = now();
          const cutoff = current - RPC_RATE_WINDOW_MS;
          let pruneIdx = 0;
          while (pruneIdx < rpcTimestamps.length && rpcTimestamps[pruneIdx]! <= cutoff) {
            pruneIdx += 1;
          }
          if (pruneIdx > 0) rpcTimestamps.splice(0, pruneIdx);
          if (rpcTimestamps.length >= maxRpcCallsPerMinute) {
            if (!disposed) {
              worker.postMessage({
                kind: 'host-rpc-result',
                id: rpcId,
                ok: false,
                error: 'rpc_quota_exceeded',
              });
            }
            return;
          }
        }

        if (maxRpcPayloadChars > 0 && exceedsPayloadChars(msg.params, maxRpcPayloadChars)) {
          if (!disposed) {
            worker.postMessage({
              kind: 'host-rpc-result',
              id: rpcId,
              ok: false,
              error: 'rpc_payload_too_large',
            });
          }
          return;
        }

        if (maxRpcCallsPerMinute > 0) {
          rpcTimestamps.push(now());
        }
        if (!isLogRpc) {
          inFlightRpc += 1;
        }

        void dispatchHostRpc(rpcMethod, msg.params, rpc)
          .then(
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
          )
          .finally(() => {
            if (!isLogRpc) {
              inFlightRpc = Math.max(0, inFlightRpc - 1);
            }
          });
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

    // Avoid cloning multi-MB entryCode across postMessage when it is already
    // statically embedded in the worker Blob script and SES Compartment
    // evaluation is not enabled. When SES is active, pass `entryCode` so the
    // Worker can evaluate it inside an isolated SES Compartment (falling back
    // to `_embeddedFactory` only if strict CSP blocks string evaluation).
    worker.postMessage({ kind: 'init', code: options?.createWorker || sesSource ? entryCode : '' });
  });

  await ready;

  const methods: ReadonlySet<string> = new Set(exportedMethods);
  const isolation: PluginSandboxIsolation = Object.freeze({
    sesLockedDown,
    compartmentIsolated,
  });

  return {
    methods,
    isolation,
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
