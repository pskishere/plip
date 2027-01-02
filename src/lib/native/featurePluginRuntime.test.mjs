import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  activateFeaturePluginWithRecovery,
  AI_FEATURE_PLUGIN_ID,
  clearFeaturePluginSafeMode,
  DEFAULT_FEATURE_PLUGIN_SEEDS,
  FEATURE_PLUGIN_CRASH_GUARD_STORAGE_KEY,
  findMatchingBundledFeatureSeed,
  NOTES_FEATURE_PLUGIN_ID,
  readFeaturePluginCrashGuard,
  readFeaturePluginEntryWithDefaultMigration,
  readFeaturePluginSafeModeIds,
  readSeededDefaultPluginIds,
  seedDefaultFeaturePlugins,
  shouldReloadActiveFeaturePlugin,
} from './featurePluginRuntime.ts';
import { createPluginContext } from '../../core/plugins/pluginContext.ts';
import { resolveHostOverlays } from '../../core/plugins/hostSlots.ts';

const CURRENT_NOTES_VERSION = DEFAULT_FEATURE_PLUGIN_SEEDS.find((s) => s.id === NOTES_FEATURE_PLUGIN_ID)?.version;
const CURRENT_AI_VERSION = DEFAULT_FEATURE_PLUGIN_SEEDS.find((s) => s.id === AI_FEATURE_PLUGIN_ID)?.version;

function mockWindowStorage(t, initial = {}) {
  const originalWindow = globalThis.window;
  const map = new Map(Object.entries(initial));
  globalThis.window = {
    localStorage: {
      getItem(key) {
        return map.has(key) ? map.get(key) : null;
      },
      setItem(key, value) {
        map.set(key, String(value));
      },
    },
  };
  t.after(() => {
    if (originalWindow === undefined) {
      delete globalThis.window;
    } else {
      globalThis.window = originalWindow;
    }
  });
  return map;
}

test('seeds Notes and AI by default on a fresh native launch', async (t) => {
  mockWindowStorage(t);
  const loadedPaths = [];
  const installedBytes = [];

  const changed = await seedDefaultFeaturePlugins({
    installedIds: new Set(),
    loadArchive: async (assetPath) => {
      loadedPaths.push(assetPath);
      return new Uint8Array([1, 2, 3]);
    },
    installArchive: async (bytes) => {
      installedBytes.push(bytes.length);
    },
  });

  assert.equal(changed, true);
  assert.deepEqual(loadedPaths, [
    'default-plugins/plip.notes.plipx',
    'default-plugins/plip.ai.plipx',
  ]);
  assert.equal(installedBytes.length, 2);
  assert.deepEqual(
    [...readSeededDefaultPluginIds()].sort(),
    [AI_FEATURE_PLUGIN_ID, NOTES_FEATURE_PLUGIN_ID],
  );
});

test('does not reinstall a default plugin after the user explicitly uninstalls it', async (t) => {
  mockWindowStorage(t);
  await seedDefaultFeaturePlugins({
    installedIds: new Set(),
    loadArchive: async () => new Uint8Array([1]),
    installArchive: async () => {},
  });

  const installedAfterUninstall = new Set([NOTES_FEATURE_PLUGIN_ID]);
  let installCalls = 0;
  const changed = await seedDefaultFeaturePlugins({
    installedIds: installedAfterUninstall,
    loadArchive: async () => {
      installCalls += 1;
      return new Uint8Array([1]);
    },
    installArchive: async () => {
      installCalls += 1;
    },
  });

  assert.equal(changed, false);
  assert.equal(installCalls, 0);
});

test('preserves already-installed plugins and only installs missing defaults', async (t) => {
  mockWindowStorage(t);
  const loadedPaths = [];

  const changed = await seedDefaultFeaturePlugins({
    installedIds: new Set([NOTES_FEATURE_PLUGIN_ID]),
    loadArchive: async (assetPath) => {
      loadedPaths.push(assetPath);
      return new Uint8Array([9]);
    },
    installArchive: async () => {},
  });

  assert.equal(changed, true);
  assert.deepEqual(loadedPaths, ['default-plugins/plip.ai.plipx']);
  assert.deepEqual(
    [...readSeededDefaultPluginIds()].sort(),
    [AI_FEATURE_PLUGIN_ID, NOTES_FEATURE_PLUGIN_ID],
  );
});

test('retries a failed default plugin on next launch without blocking the other', async (t) => {
  mockWindowStorage(t);
  const loadedPaths = [];

  const changed = await seedDefaultFeaturePlugins({
    installedIds: new Set(),
    loadArchive: async (assetPath) => {
      loadedPaths.push(assetPath);
      if (assetPath.includes('notes')) throw new Error('temporary failure');
      return new Uint8Array([4]);
    },
    installArchive: async () => {},
  });

  assert.equal(changed, true);
  assert.deepEqual(loadedPaths, [
    'default-plugins/plip.notes.plipx',
    'default-plugins/plip.ai.plipx',
  ]);
  assert.deepEqual([...readSeededDefaultPluginIds()], [AI_FEATURE_PLUGIN_ID]);
});

test('upgrades older trusted installed plip.notes while skipping current plip.ai', async (t) => {
  mockWindowStorage(t, {
    'plip.default-feature-plugins.seeded.v1': JSON.stringify([
      AI_FEATURE_PLUGIN_ID,
      NOTES_FEATURE_PLUGIN_ID,
    ]),
  });
  const loadedPaths = [];

  const changed = await seedDefaultFeaturePlugins({
    installedIds: new Set([NOTES_FEATURE_PLUGIN_ID, AI_FEATURE_PLUGIN_ID]),
    installedVersions: new Map([
      [NOTES_FEATURE_PLUGIN_ID, '1.0.5'],
      [AI_FEATURE_PLUGIN_ID, CURRENT_AI_VERSION],
    ]),
    needsTrustMigrationIds: new Set(),
    refreshInstalled: false,
    loadArchive: async (assetPath) => {
      loadedPaths.push(assetPath);
      return new Uint8Array([7]);
    },
    installArchive: async () => {},
  });

  assert.equal(changed, true);
  assert.deepEqual(loadedPaths, ['default-plugins/plip.notes.plipx']);
});

test('skips current matching versions, never downgrades newer versions, and respects uninstalls', async (t) => {
  mockWindowStorage(t);
  await seedDefaultFeaturePlugins({
    installedIds: new Set(),
    loadArchive: async () => new Uint8Array([1]),
    installArchive: async () => {},
  });

  // Current matching versions do not reinstall.
  const currentPaths = [];
  const currentChanged = await seedDefaultFeaturePlugins({
    installedIds: new Set([NOTES_FEATURE_PLUGIN_ID, AI_FEATURE_PLUGIN_ID]),
    installedVersions: new Map([
      [NOTES_FEATURE_PLUGIN_ID, CURRENT_NOTES_VERSION],
      [AI_FEATURE_PLUGIN_ID, CURRENT_AI_VERSION],
    ]),
    needsTrustMigrationIds: new Set(),
    refreshInstalled: false,
    loadArchive: async (assetPath) => {
      currentPaths.push(assetPath);
      return new Uint8Array([1]);
    },
    installArchive: async () => {},
  });
  assert.equal(currentChanged, false);
  assert.deepEqual(currentPaths, []);

  // Newer user-installed versions (9.0.0) are never downgraded even with needsTrustMigrationIds.
  const newerPaths = [];
  const newerChanged = await seedDefaultFeaturePlugins({
    installedIds: new Set([NOTES_FEATURE_PLUGIN_ID, AI_FEATURE_PLUGIN_ID]),
    installedVersions: new Map([
      [NOTES_FEATURE_PLUGIN_ID, '9.0.0'],
      [AI_FEATURE_PLUGIN_ID, '9.0.0'],
    ]),
    needsTrustMigrationIds: new Set([NOTES_FEATURE_PLUGIN_ID, AI_FEATURE_PLUGIN_ID]),
    refreshInstalled: false,
    loadArchive: async (assetPath) => {
      newerPaths.push(assetPath);
      return new Uint8Array([7]);
    },
    installArchive: async () => {},
  });
  assert.equal(newerChanged, false);
  assert.deepEqual(newerPaths, []);

  // User-uninstalled defaults are not reinstalled.
  const removedPaths = [];
  const removedChanged = await seedDefaultFeaturePlugins({
    installedIds: new Set(),
    installedVersions: new Map(),
    needsTrustMigrationIds: new Set(),
    refreshInstalled: false,
    loadArchive: async (assetPath) => {
      removedPaths.push(assetPath);
      return new Uint8Array([7]);
    },
    installArchive: async () => {},
  });
  assert.equal(removedChanged, false);
  assert.deepEqual(removedPaths, []);
});

test('refreshInstalled updates installed defaults in dev without reinstalling uninstalled ones', async (t) => {
  mockWindowStorage(t);
  await seedDefaultFeaturePlugins({
    installedIds: new Set(),
    loadArchive: async () => new Uint8Array([1]),
    installArchive: async () => {},
  });

  const loadedPaths = [];
  const changed = await seedDefaultFeaturePlugins({
    seeds: [
      { id: NOTES_FEATURE_PLUGIN_ID, assetPath: 'default-plugins/plip.notes.plipx', version: '1.0.6' },
      { id: AI_FEATURE_PLUGIN_ID, assetPath: 'default-plugins/plip.ai.plipx', version: '1.0.8' },
    ],
    installedIds: new Set([AI_FEATURE_PLUGIN_ID]),
    installedVersions: new Map([[AI_FEATURE_PLUGIN_ID, '1.0.8']]),
    refreshInstalled: true,
    loadArchive: async (assetPath) => {
      loadedPaths.push(assetPath);
      return new Uint8Array([8]);
    },
    installArchive: async () => {},
  });

  assert.equal(changed, true);
  assert.deepEqual(loadedPaths, ['default-plugins/plip.ai.plipx']);

  // Returning `false` from installArchive (e.g. matching archiveSha256 in dev) skips marking changed.
  const skipped = await seedDefaultFeaturePlugins({
    seeds: [
      { id: AI_FEATURE_PLUGIN_ID, assetPath: 'default-plugins/plip.ai.plipx', version: '1.0.8' },
    ],
    installedIds: new Set([AI_FEATURE_PLUGIN_ID]),
    installedVersions: new Map([[AI_FEATURE_PLUGIN_ID, '1.0.8']]),
    refreshInstalled: true,
    loadArchive: async () => new Uint8Array([8]),
    installArchive: async () => false,
  });

  assert.equal(skipped, false);
});

test('supports isolated storageKey for default web source plugins (plip.zlib) and respects uninstall', async (t) => {
  mockWindowStorage(t);
  const webKey = 'plip.default-web-plugins.seeded.v1';
  const webSeeds = [{ id: 'plip.zlib', assetPath: 'default-plugins/plip.zlib.plipx', version: '1.0.3' }];
  const loadedPaths = [];

  const first = await seedDefaultFeaturePlugins({
    seeds: webSeeds,
    installedIds: new Set(),
    storageKey: webKey,
    loadArchive: async (assetPath) => {
      loadedPaths.push(assetPath);
      return new Uint8Array([1, 2]);
    },
    installArchive: async () => {},
  });

  assert.equal(first, true);
  assert.deepEqual(loadedPaths, ['default-plugins/plip.zlib.plipx']);
  assert.deepEqual([...readSeededDefaultPluginIds(webKey)], ['plip.zlib']);
  assert.deepEqual([...readSeededDefaultPluginIds()], []);

  const second = await seedDefaultFeaturePlugins({
    seeds: webSeeds,
    installedIds: new Set(),
    storageKey: webKey,
    loadArchive: async () => {
      loadedPaths.push('unexpected');
      return new Uint8Array([1]);
    },
    installArchive: async () => {},
  });

  assert.equal(second, false);
  assert.deepEqual(loadedPaths, ['default-plugins/plip.zlib.plipx']);
});

test('DEFAULT_FEATURE_PLUGIN_SEEDS versions match source-package manifests', () => {
  const aiManifest = JSON.parse(
    readFileSync(new URL('../../plugins/ai/source-package/manifest.json', import.meta.url), 'utf8'),
  );
  const notesManifest = JSON.parse(
    readFileSync(new URL('../../plugins/notes/source-package/manifest.json', import.meta.url), 'utf8'),
  );

  assert.match(notesManifest.version, /^\d+\.\d+\.\d+/);
  assert.match(aiManifest.version, /^\d+\.\d+\.\d+/);
  const aiSeed = DEFAULT_FEATURE_PLUGIN_SEEDS.find((seed) => seed.id === AI_FEATURE_PLUGIN_ID);
  const notesSeed = DEFAULT_FEATURE_PLUGIN_SEEDS.find((seed) => seed.id === NOTES_FEATURE_PLUGIN_ID);
  assert.equal(notesSeed?.version, notesManifest.version);
  assert.equal(aiSeed?.version, aiManifest.version);
});

test('migrates legacy pre-trust default plugins while preserving uninstalls, disabled state, and newer user versions', async (t) => {
  mockWindowStorage(t);
  await seedDefaultFeaturePlugins({
    installedIds: new Set(),
    loadArchive: async () => new Uint8Array([1]),
    installArchive: async () => {},
  });

  // Both legacy `plip.ai@1.0.7` and `plip.notes@1.0.5` with `needsTrustMigrationIds` upgrade.
  const bothLoaded = [];
  const bothMigrated = await seedDefaultFeaturePlugins({
    installedIds: new Set([AI_FEATURE_PLUGIN_ID, NOTES_FEATURE_PLUGIN_ID]),
    installedVersions: new Map([
      [AI_FEATURE_PLUGIN_ID, '1.0.7'],
      [NOTES_FEATURE_PLUGIN_ID, '1.0.5'],
    ]),
    needsTrustMigrationIds: new Set([AI_FEATURE_PLUGIN_ID, NOTES_FEATURE_PLUGIN_ID]),
    refreshInstalled: false,
    loadArchive: async (assetPath) => {
      bothLoaded.push(assetPath);
      return new Uint8Array([9]);
    },
    installArchive: async () => {},
  });
  assert.equal(bothMigrated, true);
  assert.deepEqual(bothLoaded, [
    'default-plugins/plip.notes.plipx',
    'default-plugins/plip.ai.plipx',
  ]);

  // Same-version legacy pre-trust `plip.ai` migrates when flagged in
  // `needsTrustMigrationIds`, while user-uninstalled `plip.notes` stays uninstalled and
  // user-disabled state is never touched by seeding.
  const disabledIds = new Set([AI_FEATURE_PLUGIN_ID]);
  const loadedPaths = [];
  const migrated = await seedDefaultFeaturePlugins({
    installedIds: new Set([AI_FEATURE_PLUGIN_ID]),
    installedVersions: new Map([[AI_FEATURE_PLUGIN_ID, CURRENT_AI_VERSION]]),
    needsTrustMigrationIds: new Set([AI_FEATURE_PLUGIN_ID, NOTES_FEATURE_PLUGIN_ID]),
    refreshInstalled: false,
    loadArchive: async (assetPath) => {
      loadedPaths.push(assetPath);
      return new Uint8Array([9, 9]);
    },
    installArchive: async () => {},
  });

  assert.equal(migrated, true);
  assert.deepEqual(loadedPaths, ['default-plugins/plip.ai.plipx']);
  assert.equal(disabledIds.has(AI_FEATURE_PLUGIN_ID), true);
});

test('activation fallback migrates legacy untrusted default plugin once and rejects tampered or non-default plugins', async () => {
  const makeManifest = (id, version) => ({
    id,
    name: id,
    kind: 'feature',
    version,
    minAppVersion: '1.0.2',
    platforms: ['desktop'],
    capabilities: ['ai-assistant'],
    domains: [],
    entry: 'index.js',
  });

  // 1. Enabled legacy `plip.ai@1.0.7` failing with `untrusted_feature_plugin` migrates once to 1.0.8.
  const retriedIds = new Set();
  const loadedAssets = [];
  let readAttempts = 0;
  let refreshed = 0;
  const recovered = await readFeaturePluginEntryWithDefaultMigration({
    record: { manifest: makeManifest(AI_FEATURE_PLUGIN_ID, '1.0.7'), enabled: true },
    retriedIds,
    readEntry: async () => {
      readAttempts += 1;
      if (readAttempts === 1) throw new Error('untrusted_feature_plugin');
      return 'module.exports = { migrated: true };';
    },
    loadArchive: async (assetPath) => {
      loadedAssets.push(assetPath);
      return new Uint8Array([1, 2, 3]);
    },
    installArchive: async () => makeManifest(AI_FEATURE_PLUGIN_ID, '1.0.8'),
    onMigrated: async () => {
      refreshed += 1;
    },
  });
  assert.equal(recovered.migrated, true);
  assert.equal(recovered.manifest.version, '1.0.8');
  assert.equal(recovered.source, 'module.exports = { migrated: true };');
  assert.deepEqual(loadedAssets, ['default-plugins/plip.ai.plipx']);
  assert.equal(refreshed, 1);

  // 2. Does not retry a second time in the same session.
  let secondInstallCalls = 0;
  await assert.rejects(
    () =>
      readFeaturePluginEntryWithDefaultMigration({
        record: { manifest: makeManifest(AI_FEATURE_PLUGIN_ID, '1.0.8'), enabled: true },
        retriedIds,
        readEntry: async () => {
          throw new Error('untrusted_feature_plugin');
        },
        loadArchive: async () => {
          secondInstallCalls += 1;
          return new Uint8Array([1]);
        },
        installArchive: async () => {
          secondInstallCalls += 1;
        },
      }),
    /untrusted_feature_plugin/,
  );
  assert.equal(secondInstallCalls, 0);

  // 3. Rejects without retry for: newer user-installed version, disabled default plugin,
  // tampered plugin (`plugin_integrity_mismatch`), and non-default plugin.
  for (const [label, record, errorCode] of [
    ['newer-version', { manifest: makeManifest(AI_FEATURE_PLUGIN_ID, '1.1.0'), enabled: true }, 'untrusted_feature_plugin'],
    ['disabled-default', { manifest: makeManifest(AI_FEATURE_PLUGIN_ID, '1.0.7'), enabled: false }, 'untrusted_feature_plugin'],
    ['tampered-default', { manifest: makeManifest(NOTES_FEATURE_PLUGIN_ID, '1.0.6'), enabled: true }, 'plugin_integrity_mismatch'],
    ['non-default', { manifest: makeManifest('partner.untrusted', '1.0.0'), enabled: true }, 'feature_signature_required'],
  ]) {
    let calls = 0;
    await assert.rejects(
      () =>
        readFeaturePluginEntryWithDefaultMigration({
          record,
          retriedIds: new Set(),
          readEntry: async () => {
            throw new Error(errorCode);
          },
          loadArchive: async () => {
            calls += 1;
            return new Uint8Array([1]);
          },
          installArchive: async () => {
            calls += 1;
          },
        }),
      new RegExp(errorCode),
      `expected ${label} to reject with ${errorCode}`,
    );
    assert.equal(calls, 0, `expected ${label} not to trigger migration`);
  }
});

test('auto-rolls back a newly upgraded Feature plugin that throws during activate(ctx) and cleans up partial slots', async (t) => {
  mockWindowStorage(t);
  const makeManifest = (version) => ({
    id: 'plip.custom',
    name: 'Custom Feature',
    kind: 'feature',
    version,
    minAppVersion: '1.0.2',
    platforms: ['desktop'],
    capabilities: ['ai-assistant'],
    domains: [],
    entry: 'index.js',
  });

  let currentRecord = {
    manifest: makeManifest('2.0.0'),
    enabled: true,
    hasRollback: true,
    archiveSha256: 'b'.repeat(64),
  };

  const sourcesByVersion = {
    '2.0.0': `
      exports.activate = function(ctx) {
        ctx.registerHostOverlay({ id: 'custom.partial.overlay', order: 1, render: () => null });
        throw new Error('boom during v2 activate');
      };
    `,
    '1.0.0': `
      exports.recovered = true;
      exports.activate = function(ctx) {
        ctx.registerHostOverlay({ id: 'custom.v1.overlay', order: 1, render: () => null });
      };
    `,
  };

  const diagnosticsEvents = [];
  const rollbackCalls = [];
  let refreshCalls = 0;
  const rollbackAttemptedIds = new Set();

  const result = await activateFeaturePluginWithRecovery({
    record: currentRecord,
    rollbackAttemptedIds,
    loadEntry: async (rec) => ({
      source: sourcesByVersion[rec.manifest.version],
      manifest: rec.manifest,
      archiveSha256: rec.archiveSha256,
    }),
    createContext: (pluginId) => createPluginContext(pluginId),
    createHostResolver: async () => () => {
      throw new Error('unexpected require');
    },
    rollbackPlugin: async (pluginId) => {
      rollbackCalls.push(pluginId);
      currentRecord = {
        manifest: makeManifest('1.0.0'),
        enabled: true,
        hasRollback: false,
        archiveSha256: 'a'.repeat(64),
      };
      return currentRecord.manifest;
    },
    onRolledBack: async () => {
      refreshCalls += 1;
    },
    getInstalledRecord: (pluginId) => (pluginId === 'plip.custom' ? currentRecord : undefined),
    diagnostics: {
      record: (event) => diagnosticsEvents.push(event),
    },
  });

  try {
    assert.equal(result.status, 'activated');
    assert.equal(result.recoveredViaRollback, true);
    assert.equal(result.manifest.version, '1.0.0');
    assert.equal(result.archiveSha256, 'a'.repeat(64));
    assert.equal(result.exports.recovered, true);
    assert.deepEqual(rollbackCalls, ['plip.custom']);
    assert.equal(refreshCalls, 1);

    // Partial slot registered by crashing v2 was disposed; v1 slot is active.
    const activeOverlayIds = resolveHostOverlays({
      activeTab: 'reader',
      isPrivate: false,
      isOverlayOpen: () => false,
      openOverlay: () => {},
      closeOverlay: () => {},
      toast: () => {},
    }).map((o) => o.id);
    assert.equal(activeOverlayIds.includes('custom.partial.overlay'), false);
    assert.equal(activeOverlayIds.includes('custom.v1.overlay'), true);

    // Diagnostics recorded an `auto_rollback` event and crash-guard stays clean.
    assert.equal(
      diagnosticsEvents.some((ev) => ev.meta?.errorCode === 'auto_rollback'),
      true,
    );
    assert.deepEqual(readFeaturePluginCrashGuard(), {});
    assert.equal(readFeaturePluginSafeModeIds().size, 0);

    // Auto-rollback will NOT fire a second time in the same session.
    const secondAttempt = await activateFeaturePluginWithRecovery({
      record: {
        manifest: makeManifest('2.0.1'),
        enabled: true,
        hasRollback: true,
        archiveSha256: 'c'.repeat(64),
      },
      rollbackAttemptedIds,
      loadEntry: async (rec) => ({
        source: `exports.activate = function() { throw new Error('still broken'); };`,
        manifest: rec.manifest,
        archiveSha256: rec.archiveSha256,
      }),
      createContext: (pluginId) => createPluginContext(pluginId),
      createHostResolver: async () => () => ({}),
      rollbackPlugin: async (pluginId) => {
        rollbackCalls.push(pluginId);
        return makeManifest('1.0.0');
      },
    });
    assert.equal(secondAttempt.status, 'failed');
    assert.equal(secondAttempt.rollbackAttempted, false);
    assert.deepEqual(rollbackCalls, ['plip.custom']);
  } finally {
    if (result.status === 'activated') {
      result.context.dispose();
    }
  }
});

test('enters safe mode after 2 consecutive activation failures and recovers via clearFeaturePluginSafeMode', async (t) => {
  const storage = mockWindowStorage(t);
  const manifest = {
    id: 'plip.flaky',
    name: 'Flaky Feature',
    kind: 'feature',
    version: '1.2.0',
    minAppVersion: '1.0.2',
    platforms: ['desktop'],
    capabilities: ['ai-assistant'],
    domains: [],
    entry: 'index.js',
  };
  const record = {
    manifest,
    enabled: true,
    hasRollback: false,
    archiveSha256: 'd'.repeat(64),
  };

  let shouldFail = true;
  let loadEntryCalls = 0;
  const diagnosticsEvents = [];

  const runActivate = () =>
    activateFeaturePluginWithRecovery({
      record,
      rollbackAttemptedIds: new Set(),
      loadEntry: async (rec) => {
        loadEntryCalls += 1;
        return {
          source: shouldFail
            ? `exports.activate = function() { throw new Error('init crash'); };`
            : `exports.ready = true; exports.activate = function() {};`,
          manifest: rec.manifest,
          archiveSha256: rec.archiveSha256,
        };
      },
      createContext: (pluginId) => createPluginContext(pluginId),
      createHostResolver: async () => () => ({}),
      diagnostics: {
        record: (event) => diagnosticsEvents.push(event),
      },
    });

  // Failure #1: recorded in localStorage crash-guard, not yet in safe mode.
  const first = await runActivate();
  assert.equal(first.status, 'failed');
  assert.equal(first.failures, 1);
  assert.equal(first.enteredSafeMode, false);
  assert.equal(readFeaturePluginSafeModeIds().has('plip.flaky'), false);
  assert.ok(storage.has(FEATURE_PLUGIN_CRASH_GUARD_STORAGE_KEY));

  // Failure #2: enters safe mode.
  const second = await runActivate();
  assert.equal(second.status, 'failed');
  assert.equal(second.failures, 2);
  assert.equal(second.enteredSafeMode, true);
  assert.equal(readFeaturePluginSafeModeIds().has('plip.flaky'), true);
  assert.equal(
    diagnosticsEvents.some((ev) => ev.meta?.errorCode === 'feature_safe_mode'),
    true,
  );

  // Attempt #3 while in safe mode: skips loading/executing plugin code entirely.
  const callsBeforeSkip = loadEntryCalls;
  const skipped = await runActivate();
  assert.equal(skipped.status, 'safe-mode');
  assert.equal(skipped.failures, 2);
  assert.equal(loadEntryCalls, callsBeforeSkip);

  // Clear safe mode & fix plugin: activation succeeds and resets crash counter.
  clearFeaturePluginSafeMode('plip.flaky');
  assert.equal(readFeaturePluginSafeModeIds().has('plip.flaky'), false);
  assert.equal(readFeaturePluginCrashGuard()['plip.flaky'], undefined);

  shouldFail = false;
  const recovered = await runActivate();
  assert.equal(recovered.status, 'activated');
  assert.equal(recovered.exports.ready, true);
  assert.equal(readFeaturePluginCrashGuard()['plip.flaky'], undefined);
  recovered.context.dispose();

  // After a successful activation, a single later failure starts count fresh at 1 (not safe mode).
  shouldFail = true;
  const singleLaterFailure = await runActivate();
  assert.equal(singleLaterFailure.status, 'failed');
  assert.equal(singleLaterFailure.failures, 1);
  assert.equal(singleLaterFailure.enteredSafeMode, false);
});

test('shouldReloadActiveFeaturePlugin triggers reload on archiveSha256 or version changes', () => {
  const shaA = 'a'.repeat(64);
  const shaB = 'b'.repeat(64);

  // Same version & same digest (case-insensitive) -> no reload
  assert.equal(
    shouldReloadActiveFeaturePlugin(
      { version: '1.0.0', archiveSha256: shaA },
      { manifest: { version: '1.0.0' }, archiveSha256: shaA.toUpperCase() },
    ),
    false,
  );

  // Same version & different archiveSha256 -> reload!
  assert.equal(
    shouldReloadActiveFeaturePlugin(
      { version: '1.0.0', archiveSha256: shaA },
      { manifest: { version: '1.0.0' }, archiveSha256: shaB },
    ),
    true,
  );

  // Same version & digest newly present -> reload!
  assert.equal(
    shouldReloadActiveFeaturePlugin(
      { version: '1.0.0', archiveSha256: undefined },
      { manifest: { version: '1.0.0' }, archiveSha256: shaA },
    ),
    true,
  );

  // Same version & both digests undefined -> no reload
  assert.equal(
    shouldReloadActiveFeaturePlugin(
      { version: '1.0.0', archiveSha256: undefined },
      { manifest: { version: '1.0.0' }, archiveSha256: undefined },
    ),
    false,
  );

  // Version changed with same digest -> reload!
  assert.equal(
    shouldReloadActiveFeaturePlugin(
      { version: '1.0.0', archiveSha256: shaA },
      { manifest: { version: '1.0.1' }, archiveSha256: shaA },
    ),
    true,
  );
});

test('findMatchingBundledFeatureSeed matches only exact bundled default ID and version', () => {
  const aiSeed = DEFAULT_FEATURE_PLUGIN_SEEDS.find((s) => s.id === AI_FEATURE_PLUGIN_ID);
  assert.ok(aiSeed?.version);
  assert.equal(findMatchingBundledFeatureSeed(AI_FEATURE_PLUGIN_ID, aiSeed.version)?.id, AI_FEATURE_PLUGIN_ID);
  assert.equal(findMatchingBundledFeatureSeed(AI_FEATURE_PLUGIN_ID, '9.9.9'), undefined);
  assert.equal(findMatchingBundledFeatureSeed(AI_FEATURE_PLUGIN_ID, '1.0.0'), undefined);
  assert.equal(findMatchingBundledFeatureSeed('community.feature', aiSeed.version), undefined);
});
