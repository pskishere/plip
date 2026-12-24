import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractDiagnosticHost,
  formatPluginDiagnosticsReport,
  PluginDiagnosticsStore,
  sanitizeDiagnosticMessage,
} from './pluginDiagnostics.ts';
import { PluginRuntimeManager } from './pluginRuntime.ts';

test('sanitizeDiagnosticMessage redacts secrets, cookies, query tokens, and control chars', () => {
  const raw =
    'Authorization: Bearer sk_live_secret123\nCookie: SAPISID=abc999; SESSDATA=xyz\turl=https://api.example.com/v1?api_key=my_key_42&page=1';
  const clean = sanitizeDiagnosticMessage(raw);
  assert.ok(!clean.includes('sk_live_secret123'));
  assert.ok(!clean.includes('abc999'));
  assert.ok(!clean.includes('xyz'));
  assert.ok(!clean.includes('my_key_42'));
  assert.ok(!clean.includes('\n'));
  assert.ok(!clean.includes('\t'));
  assert.ok(clean.includes('[REDACTED]'));
  assert.ok(clean.includes('page=1'));

  const truncated = sanitizeDiagnosticMessage('x'.repeat(800), 40);
  assert.equal(truncated.length, 40);
  assert.ok(truncated.endsWith('…'));
});

test('extractDiagnosticHost strips paths, query strings, and credentials', () => {
  assert.equal(
    extractDiagnosticHost('https://user:pass@API.Example.COM:8443/v1/search?token=secret'),
    'api.example.com',
  );
  assert.equal(extractDiagnosticHost('not a url'), undefined);
});

test('PluginDiagnosticsStore bounds entries per plugin, isolates plugins, and summarizes stats', () => {
  const store = new PluginDiagnosticsStore({ maxEntriesPerPlugin: 3 });
  let pluginANotifications = 0;
  let pluginBNotifications = 0;
  const unsubA = store.subscribePlugin('plugin.a', () => {
    pluginANotifications += 1;
  });
  const unsubB = store.subscribePlugin('plugin.b', () => {
    pluginBNotifications += 1;
  });

  store.record({ pluginId: 'plugin.a', category: 'log', level: 'info', message: 'msg-1' });
  store.record({
    pluginId: 'plugin.a',
    category: 'call',
    level: 'info',
    message: 'search() ok',
    meta: { method: 'search', durationMs: 100 },
  });
  store.record({
    pluginId: 'plugin.a',
    category: 'http',
    level: 'warn',
    message: 'GET api.example.com → 429',
    meta: { httpMethod: 'GET', host: 'api.example.com', status: 429, durationMs: 250 },
  });
  store.record({
    pluginId: 'plugin.a',
    category: 'call',
    level: 'error',
    message: 'search() failed: timeout',
    meta: { method: 'search', durationMs: 300, errorCode: 'timeout' },
  });
  store.record({ pluginId: 'plugin.b', category: 'log', level: 'info', message: 'other-plugin' });

  assert.equal(pluginANotifications, 4);
  assert.equal(pluginBNotifications, 1);

  const aEntries = store.getEntries('plugin.a');
  assert.equal(aEntries.length, 3);
  assert.equal(aEntries[0].message, 'search() ok'); // msg-1 evicted
  assert.equal(store.getEntries('plugin.a', { category: 'call' }).length, 2);
  assert.equal(store.getEntries('plugin.a', { level: 'error' }).length, 1);

  const summary = store.getSummary('plugin.a');
  assert.deepEqual(summary, {
    total: 3,
    errors: 1,
    warnings: 1,
    calls: 2,
    httpRequests: 1,
    avgCallMs: 200,
  });

  store.clear('plugin.a');
  assert.equal(store.getEntries('plugin.a').length, 0);
  assert.equal(store.getEntries('plugin.b').length, 1);

  unsubA();
  unsubB();
});

test('PluginRuntimeManager records lifecycle, call telemetry, circuit-breaker trips, and restarts', async () => {
  const diagnostics = new PluginDiagnosticsStore();
  let shouldTimeout = false;
  let disposedCount = 0;

  const runtime = new PluginRuntimeManager({
    diagnostics,
    maxConsecutiveFailures: 2,
    listPlugins: async () => [
      {
        hasBackup: false,
        enabled: true,
        manifest: {
          id: 'vendor.demo',
          name: 'Demo Source',
          version: '1.2.3',
          minAppVersion: '1.0.0',
          platforms: ['desktop'],
          capabilities: ['book-search'],
          domains: ['api.example.com'],
          entry: 'index.js',
        },
      },
    ],
    readEntry: async () => 'module.exports = { search() {} };',
    createRpc: () => ({
      http: { fetch: async () => ({ status: 200, url: 'https://api.example.com', headers: {}, bodyText: '{}' }) },
      auth: { getSession: async () => ({ signedIn: false }), saveSession: async () => {}, clearSession: async () => {} },
      storage: { get: async () => null, set: async () => {}, remove: async () => {} },
      log: { info: () => {}, warn: () => {}, error: () => {} },
    }),
    createSandbox: async () => ({
      methods: new Set(['search', 'resolveDownload']),
      hasMethod: (name) => name === 'search' || name === 'resolveDownload',
      call: async (method) => {
        if (shouldTimeout) throw new Error('timeout');
        return { ok: true, method };
      },
      dispose: () => {
        disposedCount += 1;
      },
    }),
  });

  await runtime.refresh();
  assert.deepEqual(runtime.getExportedMethods('vendor.demo'), []);

  const res = await runtime.callPlugin('vendor.demo', 'search', { query: 'test', page: 1 });
  assert.deepEqual(res, { ok: true, method: 'search' });
  assert.deepEqual(runtime.getExportedMethods('vendor.demo'), ['resolveDownload', 'search']);
  assert.equal(runtime.getConsecutiveFailures('vendor.demo'), 0);

  // Trigger 2 consecutive timeouts to trip circuit breaker.
  shouldTimeout = true;
  await assert.rejects(() => runtime.callPlugin('vendor.demo', 'search'), /timeout/);
  assert.equal(runtime.getConsecutiveFailures('vendor.demo'), 1);
  await assert.rejects(() => runtime.callPlugin('vendor.demo', 'search'), /timeout/);
  assert.equal(runtime.getHealth('vendor.demo'), 'tripped');
  assert.equal(runtime.getConsecutiveFailures('vendor.demo'), 2);
  assert.equal(disposedCount, 1);

  // Reset health and verify lifecycle log + formatted report.
  runtime.resetHealth('vendor.demo');
  assert.equal(runtime.getHealth('vendor.demo'), 'idle');
  assert.equal(runtime.getConsecutiveFailures('vendor.demo'), 0);

  const entries = diagnostics.getEntries('vendor.demo');
  assert.ok(entries.some((e) => e.category === 'lifecycle' && e.message.includes('Sandbox ready')));
  assert.ok(entries.some((e) => e.category === 'call' && e.level === 'info' && e.meta?.method === 'search'));
  assert.ok(entries.some((e) => e.category === 'call' && e.level === 'error' && e.meta?.errorCode === 'timeout'));
  assert.ok(entries.some((e) => e.category === 'lifecycle' && e.meta?.errorCode === 'plugin_tripped'));
  assert.ok(entries.some((e) => e.category === 'lifecycle' && e.message === 'Circuit breaker reset'));

  const report = formatPluginDiagnosticsReport({
    pluginId: 'vendor.demo',
    pluginName: 'Demo Source',
    version: '1.2.3',
    kind: 'source',
    enabled: true,
    health: 'idle',
    consecutiveFailures: 0,
    maxFailures: 2,
    exportedMethods: ['resolveDownload', 'search'],
    entries,
    generatedAt: Date.UTC(2026, 11, 25, 0, 0, 0),
  });
  assert.ok(report.includes('Plugin: Demo Source (vendor.demo) v1.2.3'));
  assert.ok(report.includes('Exported Methods: resolveDownload, search'));
  assert.ok(report.includes('[CALL     ] search() ok'));
  assert.ok(report.includes('code=plugin_tripped'));
});
