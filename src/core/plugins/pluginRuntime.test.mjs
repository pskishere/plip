import test from 'node:test';
import assert from 'node:assert/strict';
import { PluginRuntimeManager } from './pluginRuntime.ts';

const ytRecord = {
  hasBackup: false,
  manifest: {
    id: 'plip.youtube',
    name: 'YouTube Source',
    version: '1.0.0',
    minAppVersion: '1.0.2',
    platforms: ['desktop'],
    capabilities: ['media-resolve', 'media-collection', 'media-subtitles'],
    domains: ['www.youtube.com'],
    urlMatchPatterns: ['https://*.youtube.com/*', 'https://youtu.be/*'],
    entry: 'index.js',
  },
};

test('PluginRuntimeManager matches URLs, boots lazily, trips circuit breaker on repeated timeouts, and disposes cleanly', async () => {
  let bootCount = 0;
  let disposedCount = 0;
  let shouldTimeout = false;

  const manager = new PluginRuntimeManager({
    maxConsecutiveFailures: 2,
    listPlugins: async () => [ytRecord],
    readEntry: async () => 'module.exports = {};',
    createRpc: () => ({}),
    createSandbox: async () => {
      bootCount += 1;
      return {
        call: async (method, params) => {
          if (shouldTimeout) throw new Error('timeout');
          return { method, params };
        },
        dispose: () => { disposedCount += 1; },
      };
    },
  });

  await manager.refresh();
  assert.equal(manager.findMediaPluginForUrl('https://youtu.be/dQw4w9WgXcQ')?.manifest.id, 'plip.youtube');
  assert.equal(manager.findMediaPluginForUrl('https://evil.com/watch?v=1'), null);
  assert.equal(manager.getHealth('plip.youtube'), 'idle');

  const res = await manager.callPlugin('plip.youtube', 'resolveMedia', 'https://youtu.be/abc');
  assert.deepEqual(res, { method: 'resolveMedia', params: 'https://youtu.be/abc' });
  assert.equal(bootCount, 1);
  assert.equal(manager.getHealth('plip.youtube'), 'ready');

  // Consecutive timeouts trip the circuit breaker and terminate the sandbox.
  shouldTimeout = true;
  await assert.rejects(() => manager.callPlugin('plip.youtube', 'resolveMedia', 'x'), /timeout/);
  assert.equal(manager.getHealth('plip.youtube'), 'ready');
  await assert.rejects(() => manager.callPlugin('plip.youtube', 'resolveMedia', 'x'), /timeout/);
  assert.equal(manager.getHealth('plip.youtube'), 'tripped');
  assert.equal(disposedCount, 1);

  await assert.rejects(() => manager.callPlugin('plip.youtube', 'resolveMedia', 'x'), /plugin_tripped/);

  // Invalidate / reset recovers the plugin cleanly.
  shouldTimeout = false;
  manager.invalidate('plip.youtube');
  assert.equal(manager.getHealth('plip.youtube'), 'idle');
  await manager.callPlugin('plip.youtube', 'resolveMedia', 'ok');
  assert.equal(bootCount, 2);

  manager.disposeAll();
  assert.equal(disposedCount, 2);
});
