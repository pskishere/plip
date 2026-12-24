import test from 'node:test';
import assert from 'node:assert/strict';
import { PluginRuntimeManager } from './pluginRuntime.ts';

const makeYtRecord = (version = '1.0.0') => ({
  hasBackup: false,
  manifest: {
    id: 'plip.youtube',
    name: 'YouTube Source',
    version,
    minAppVersion: '1.0.2',
    platforms: ['desktop'],
    capabilities: ['media-resolve', 'media-collection', 'media-subtitles'],
    domains: ['www.youtube.com'],
    urlMatchPatterns: ['https://*.youtube.com/*', 'https://youtu.be/*'],
    entry: 'index.js',
  },
});

test('PluginRuntimeManager matches URLs, deduplicates concurrent boots, trips breaker only on infra errors, and recovers', async () => {
  let bootCount = 0;
  let disposedCount = 0;
  let nextError = null;
  let releaseBoot = null;
  let notifyCount = 0;

  const manager = new PluginRuntimeManager({
    maxConsecutiveFailures: 2,
    listPlugins: async () => [makeYtRecord('1.0.0')],
    readEntry: async () => 'module.exports = {};',
    createRpc: () => ({}),
    createSandbox: async () => {
      bootCount += 1;
      if (releaseBoot) {
        await releaseBoot;
        releaseBoot = null;
      }
      return {
        call: async (method, params) => {
          if (nextError) throw new Error(nextError);
          return { method, params };
        },
        dispose: () => { disposedCount += 1; },
      };
    },
  });

  const unsubscribe = manager.subscribe(() => { notifyCount += 1; });
  await manager.refresh();
  assert.equal(manager.findMediaPluginForUrl('https://youtu.be/dQw4w9WgXcQ')?.manifest.id, 'plip.youtube');
  assert.equal(manager.findMediaPluginForUrl('https://evil.com/watch?v=1'), null);
  assert.equal(manager.getByCapability('media-resolve').length, 1);
  assert.equal(manager.getByCapability('book-search').length, 0);
  assert.equal(manager.getHealth('plip.youtube'), 'idle');

  // Concurrent calls share a single lazy sandbox boot.
  const bootGate = Promise.withResolvers();
  releaseBoot = bootGate.promise;
  const p1 = manager.callPlugin('plip.youtube', 'resolveMedia', 'https://youtu.be/a');
  const p2 = manager.callPlugin('plip.youtube', 'resolveMedia', 'https://youtu.be/b');
  bootGate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(bootCount, 1);
  assert.equal(r1.params, 'https://youtu.be/a');
  assert.equal(r2.params, 'https://youtu.be/b');
  assert.equal(manager.getHealth('plip.youtube'), 'ready');

  // Business-level errors (e.g. rate_limited / auth_required) do not trip the circuit breaker.
  nextError = 'rate_limited';
  await assert.rejects(() => manager.callPlugin('plip.youtube', 'resolveMedia', 'x'), /rate_limited/);
  await assert.rejects(() => manager.callPlugin('plip.youtube', 'resolveMedia', 'x'), /rate_limited/);
  assert.equal(manager.getHealth('plip.youtube'), 'ready');

  // A success resets an in-progress timeout failure streak before it hits maxConsecutiveFailures.
  nextError = 'timeout';
  await assert.rejects(() => manager.callPlugin('plip.youtube', 'resolveMedia', 'x'), /timeout/);
  nextError = null;
  await manager.callPlugin('plip.youtube', 'resolveMedia', 'ok');
  nextError = 'timeout';
  await assert.rejects(() => manager.callPlugin('plip.youtube', 'resolveMedia', 'x'), /timeout/);
  assert.equal(manager.getHealth('plip.youtube'), 'ready');

  // Two consecutive timeouts trip the circuit breaker and dispose the sandbox.
  await assert.rejects(() => manager.callPlugin('plip.youtube', 'resolveMedia', 'x'), /timeout/);
  assert.equal(manager.getHealth('plip.youtube'), 'tripped');
  assert.equal(disposedCount, 1);
  await assert.rejects(() => manager.callPlugin('plip.youtube', 'resolveMedia', 'x'), /plugin_tripped/);

  // Invalidate / reset recovers the plugin cleanly.
  nextError = null;
  manager.invalidate('plip.youtube');
  assert.equal(manager.getHealth('plip.youtube'), 'idle');
  await manager.callPlugin('plip.youtube', 'resolveMedia', 'ok');
  assert.equal(bootCount, 2);

  // resolveBookDownload normalizes thrown errors into SourceErrorCode.
  nextError = 'auth_required';
  assert.deepEqual(
    await manager.resolveBookDownload('plip.youtube', { externalId: '1', item: { externalId: '1', title: 't' } }),
    { ok: false, errorCode: 'auth_required' },
  );

  manager.disposeAll();
  assert.equal(disposedCount, 2);
  assert.ok(notifyCount > 0);
  unsubscribe();
});

test('PluginRuntimeManager.refresh invalidates active sandboxes when a plugin version changes or is uninstalled', async () => {
  let installed = [makeYtRecord('1.0.0')];
  let bootCount = 0;
  let disposedCount = 0;

  const manager = new PluginRuntimeManager({
    listPlugins: async () => installed,
    readEntry: async () => 'module.exports = {};',
    createRpc: () => ({}),
    createSandbox: async () => {
      bootCount += 1;
      return {
        call: async () => 'ok',
        dispose: () => { disposedCount += 1; },
      };
    },
  });

  await manager.refresh();
  await manager.callPlugin('plip.youtube', 'ping');
  assert.equal(bootCount, 1);
  assert.equal(disposedCount, 0);

  // Same version refresh preserves warm sandbox.
  await manager.refresh();
  assert.equal(disposedCount, 0);
  assert.equal(manager.getHealth('plip.youtube'), 'ready');

  // Version upgrade invalidates the stale sandbox so the new entry code boots next.
  installed = [makeYtRecord('1.1.0')];
  await manager.refresh();
  assert.equal(disposedCount, 1);
  assert.equal(manager.getHealth('plip.youtube'), 'idle');

  await manager.callPlugin('plip.youtube', 'ping');
  assert.equal(bootCount, 2);

  // Uninstall also disposes the active sandbox.
  installed = [];
  await manager.refresh();
  assert.equal(disposedCount, 2);
  assert.equal(manager.getHealth('plip.youtube'), 'idle');
});
