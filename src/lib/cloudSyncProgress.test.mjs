import test from 'node:test';
import assert from 'node:assert/strict';

import {
  clearWebCloudSession,
  readCloudSyncProgress,
  readWebCloudSession,
  writeCloudSyncProgress,
  writeWebCloudSession,
} from './cloudSyncProgress.ts';
import { getKV, setKvBackendOverride } from './storage/db.ts';
import { installMemoryIndexedDB } from './storage/testMemoryIndexedDb.mjs';

test('web WebDAV session persists encrypted in IndexedDB across reloads and clears on disconnect', async () => {
  const env = installMemoryIndexedDB();
  try {
    assert.equal(await readWebCloudSession(), null);

    const session = {
      provider: 'webdav',
      account: 'acc_hash_123',
      url: 'https://dav.example.com/Plip',
      username: 'reader@example.com',
      password: 'super-secret-app-password',
      displayAccount: 'reader@example.com@dav.example.com/Plip',
    };

    await writeWebCloudSession(session);

    // Stored record is encrypted (password does not appear in plaintext).
    const rawEnvelope = await getKV('plip-web-cloud-session-v1');
    assert.equal(typeof rawEnvelope?.iv, 'string');
    assert.equal(typeof rawEnvelope?.ct, 'string');
    assert.equal(JSON.stringify(rawEnvelope).includes('super-secret-app-password'), false);

    // Encryption key is non-extractable.
    const storedKey = await getKV('plip-web-cloud-session-key-v1');
    assert.equal(storedKey instanceof CryptoKey, true);
    assert.equal(storedKey.extractable, false);

    // Simulated page refresh reads back the exact WebDAV session.
    const restored = await readWebCloudSession();
    assert.deepEqual(restored, session);

    // Clearing on disconnect wipes both ciphertext and key.
    await clearWebCloudSession();
    assert.equal(await readWebCloudSession(), null);
    assert.equal(await getKV('plip-web-cloud-session-v1'), null);
    assert.equal(await getKV('plip-web-cloud-session-key-v1'), null);
  } finally {
    env.restore();
  }
});

test('web WebDAV session falls back gracefully if storage strips CryptoKey instances', async () => {
  const store = new Map();
  setKvBackendOverride({
    async get(key) {
      const raw = store.get(key);
      return raw === undefined ? undefined : JSON.parse(raw);
    },
    async set(key, value) {
      store.set(key, JSON.stringify(value));
    },
  });
  try {
    const session = {
      provider: 'webdav',
      account: 'acc_json_backend',
      url: 'https://dav.example.com/Plip',
      username: 'alice',
      password: 'pw',
    };
    await writeWebCloudSession(session);
    const restored = await readWebCloudSession();
    assert.deepEqual(restored, session);

    await clearWebCloudSession();
    assert.equal(await readWebCloudSession(), null);
  } finally {
    setKvBackendOverride(null);
  }
});

test('readCloudSyncProgress preserves lastSync from localStorage after reopening tab with empty sessionStorage', () => {
  const prevSession = globalThis.sessionStorage;
  const prevLocal = globalThis.localStorage;
  const sessionMap = new Map();
  const localMap = new Map();
  globalThis.sessionStorage = {
    getItem: (k) => sessionMap.get(k) ?? null,
    setItem: (k, v) => sessionMap.set(k, String(v)),
    removeItem: (k) => sessionMap.delete(k),
  };
  globalThis.localStorage = {
    getItem: (k) => localMap.get(k) ?? null,
    setItem: (k, v) => localMap.set(k, String(v)),
    removeItem: (k) => localMap.delete(k),
  };
  try {
    const account = { provider: 'webdav', account: 'acc_1' };
    const ts = 1798889000000;
    writeCloudSyncProgress(account, { queued: false, lastSync: ts });
    assert.equal(readCloudSyncProgress(account).lastSync, ts);

    // Simulate closing and reopening the browser tab / PWA (sessionStorage cleared).
    sessionMap.clear();
    assert.equal(readCloudSyncProgress(account).lastSync, ts);
    assert.equal(readCloudSyncProgress(account).queued, false);
  } finally {
    globalThis.sessionStorage = prevSession;
    globalThis.localStorage = prevLocal;
  }
});
