// Shared transactional in-memory IndexedDB + IDBKeyRange test harness for Node unit tests.

export class MemoryIDBKeyRange {
  constructor(lower, upper, lowerOpen = false, upperOpen = false) {
    this.lower = lower;
    this.upper = upper;
    this.lowerOpen = lowerOpen;
    this.upperOpen = upperOpen;
  }

  static only(value) {
    return new MemoryIDBKeyRange(value, value, false, false);
  }

  static bound(lower, upper, lowerOpen = false, upperOpen = false) {
    return new MemoryIDBKeyRange(lower, upper, lowerOpen, upperOpen);
  }

  includes(key) {
    if (this.lower !== undefined) {
      if (this.lowerOpen ? !(key > this.lower) : !(key >= this.lower)) return false;
    }
    if (this.upper !== undefined) {
      if (this.upperOpen ? !(key < this.upper) : !(key <= this.upper)) return false;
    }
    return true;
  }
}

function cloneValue(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (typeof CryptoKey !== 'undefined' && val instanceof CryptoKey) return val;
  if (val instanceof Blob) return val;
  if (val instanceof Uint8Array) return val.slice();
  if (val instanceof ArrayBuffer) return val.slice(0);
  if (Array.isArray(val)) return val.map(cloneValue);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = cloneValue(v);
  }
  return out;
}

export function createMemoryIndexedDB() {
  const databases = new Map();
  let failureHook = null;

  function ensureDbRecord(name) {
    let record = databases.get(name);
    if (!record) {
      record = { stores: new Map(), connections: new Set() };
      databases.set(name, record);
    }
    return record;
  }

  function makeDatabaseHandle(name) {
    const record = ensureDbRecord(name);

    const handle = {
      name,
      onversionchange: null,
      objectStoreNames: {
        contains(storeName) {
          return record.stores.has(storeName);
        },
      },
      createObjectStore(storeName, opts = {}) {
        const store = {
          name: storeName,
          keyPath: opts.keyPath ?? null,
          indexes: new Map(),
          records: new Map(),
        };
        record.stores.set(storeName, store);
        return {
          createIndex(indexName, keyPath) {
            store.indexes.set(indexName, keyPath);
          },
        };
      },
      close() {
        record.connections.delete(handle);
      },
      transaction(storeNames, mode = 'readonly') {
        const names = Array.isArray(storeNames) ? storeNames : [storeNames];
        // Snapshot touched stores so transaction abort rolls back atomically.
        const snapshots = new Map();
        if (mode === 'readwrite') {
          for (const storeName of names) {
            const store = record.stores.get(storeName);
            if (store) {
              const copy = new Map();
              for (const [k, v] of store.records.entries()) copy.set(k, cloneValue(v));
              snapshots.set(storeName, copy);
            }
          }
        }

        let pending = 0;
        let finished = false;
        let aborted = false;
        let finishScheduled = false;

        const rollback = () => {
          for (const [sName, snap] of snapshots.entries()) {
            const s = record.stores.get(sName);
            if (s) s.records = snap;
          }
        };

        const scheduleFinish = () => {
          if (finishScheduled || finished || pending > 0) return;
          finishScheduled = true;
          queueMicrotask(() => {
            finishScheduled = false;
            if (finished || aborted || pending > 0) return;
            finished = true;
            tx.oncomplete?.({ target: tx });
          });
        };

        const tx = {
          mode,
          error: null,
          oncomplete: null,
          onerror: null,
          onabort: null,
          abort(err) {
            if (finished) return;
            aborted = true;
            finished = true;
            if (err && !tx.error) tx.error = err;
            rollback();
            queueMicrotask(() => {
              tx.onabort?.({ target: tx });
            });
          },
          objectStore(storeName) {
            if (!names.includes(storeName)) {
              throw new Error(`Store ${storeName} not in transaction`);
            }
            const store = record.stores.get(storeName);
            if (!store) throw new Error(`Object store not found: ${storeName}`);

            const failRequest = (req, error) => {
              req.error = error instanceof Error ? error : new Error(String(error));
              tx.error = req.error;
              req.onerror?.({ target: req });
              if (!aborted && !finished) {
                aborted = true;
                finished = true;
                rollback();
                tx.onerror?.({ target: tx });
                tx.onabort?.({ target: tx });
              }
            };

            const runRequest = (op, keyOrVal, executor) => {
              const req = { result: undefined, error: null, onsuccess: null, onerror: null };
              pending += 1;
              queueMicrotask(() => {
                if (aborted) {
                  pending -= 1;
                  return;
                }
                try {
                  const injected = failureHook?.(op, storeName, keyOrVal);
                  if (injected) throw injected;
                  req.result = executor();
                  pending -= 1;
                  req.onsuccess?.({ target: req });
                  scheduleFinish();
                } catch (error) {
                  pending -= 1;
                  failRequest(req, error);
                }
              });
              return req;
            };

            const matchEntries = (entries, query) => {
              if (query === undefined || query === null) return entries;
              if (query instanceof MemoryIDBKeyRange) {
                return entries.filter(([k]) => query.includes(k));
              }
              return entries.filter(([k]) => k === query);
            };

            return {
              put(value, explicitKey) {
                const key = explicitKey !== undefined ? explicitKey : store.keyPath ? value[store.keyPath] : undefined;
                return runRequest('put', { key, value }, () => {
                  if (key === undefined || key === null) {
                    throw new Error(`Missing key for store ${storeName}`);
                  }
                  store.records.set(key, cloneValue(value));
                  return key;
                });
              },
              get(key) {
                return runRequest('get', key, () => {
                  const val = store.records.get(key);
                  return val === undefined ? undefined : cloneValue(val);
                });
              },
              getAll(query) {
                return runRequest('getAll', query, () => {
                  const entries = [...store.records.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
                  return matchEntries(entries, query).map(([, v]) => cloneValue(v));
                });
              },
              getAllKeys(query) {
                return runRequest('getAllKeys', query, () => {
                  const entries = [...store.records.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
                  return matchEntries(entries, query).map(([k]) => k);
                });
              },
              delete(keyOrRange) {
                return runRequest('delete', keyOrRange, () => {
                  if (keyOrRange instanceof MemoryIDBKeyRange) {
                    for (const k of [...store.records.keys()]) {
                      if (keyOrRange.includes(k)) store.records.delete(k);
                    }
                  } else {
                    store.records.delete(keyOrRange);
                  }
                  return undefined;
                });
              },
              index(indexName) {
                const indexKeyPath = store.indexes.get(indexName);
                if (!indexKeyPath) throw new Error(`Index not found: ${storeName}.${indexName}`);
                const indexedEntries = (query) => {
                  const all = [...store.records.entries()]
                    .map(([pk, v]) => ({ indexKey: v?.[indexKeyPath], primaryKey: pk, value: v }))
                    .filter((item) => item.indexKey !== undefined)
                    .sort((a, b) => (a.indexKey < b.indexKey ? -1 : a.indexKey > b.indexKey ? 1 : 0));
                  if (query === undefined || query === null) return all;
                  if (query instanceof MemoryIDBKeyRange) {
                    return all.filter((item) => query.includes(item.indexKey));
                  }
                  return all.filter((item) => item.indexKey === query);
                };

                const openCursorImpl = (query, keysOnly) => {
                  const req = { result: null, error: null, onsuccess: null, onerror: null };
                  let list = null;
                  let idx = 0;

                  const step = () => {
                    pending += 1;
                    queueMicrotask(() => {
                      if (aborted) {
                        pending -= 1;
                        return;
                      }
                      try {
                        const injected = failureHook?.(keysOnly ? 'openKeyCursor' : 'openCursor', storeName, query);
                        if (injected) throw injected;
                        if (list === null) list = indexedEntries(query);
                        if (idx >= list.length) {
                          req.result = null;
                        } else {
                          const item = list[idx++];
                          req.result = keysOnly
                            ? { key: item.indexKey, primaryKey: item.primaryKey, continue: () => step() }
                            : { key: item.indexKey, primaryKey: item.primaryKey, value: cloneValue(item.value), continue: () => step() };
                        }
                        pending -= 1;
                        req.onsuccess?.({ target: req });
                        scheduleFinish();
                      } catch (error) {
                        pending -= 1;
                        failRequest(req, error);
                      }
                    });
                  };

                  step();
                  return req;
                };

                return {
                  getAll(query) {
                    return runRequest('index.getAll', { indexName, query }, () =>
                      indexedEntries(query).map((item) => cloneValue(item.value)),
                    );
                  },
                  openKeyCursor(query) {
                    return openCursorImpl(query, true);
                  },
                  openCursor(query) {
                    return openCursorImpl(query, false);
                  },
                };
              },
            };
          },
        };

        scheduleFinish();
        return tx;
      },
    };

    record.connections.add(handle);
    return handle;
  }

  const idb = {
    open(name) {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null, onblocked: null };
      queueMicrotask(() => {
        const record = ensureDbRecord(name);
        const isNew = record.stores.size === 0;
        const db = makeDatabaseHandle(name);
        req.result = db;
        if (isNew) {
          req.onupgradeneeded?.({ target: req });
        }
        req.onsuccess?.({ target: req });
      });
      return req;
    },
  };

  function resetDbHandle() {
    for (const record of databases.values()) {
      for (const conn of [...record.connections]) {
        conn.onversionchange?.();
      }
      record.connections.clear();
    }
  }

  return {
    idb,
    open: idb.open,
    setFailureHook(fn) {
      failureHook = fn;
    },
    resetDbHandle,
    reset() {
      failureHook = null;
      resetDbHandle();
      databases.clear();
    },
    getStoreRecords(dbName, storeName) {
      const store = databases.get(dbName)?.stores.get(storeName);
      return store ? store.records : new Map();
    },
  };
}

export function installMemoryIndexedDB() {
  const prevIdb = globalThis.indexedDB;
  const prevRange = globalThis.IDBKeyRange;
  const harness = createMemoryIndexedDB();
  globalThis.indexedDB = harness.idb;
  globalThis.IDBKeyRange = MemoryIDBKeyRange;
  return {
    harness,
    restore() {
      harness.reset();
      if (prevIdb === undefined) delete globalThis.indexedDB;
      else globalThis.indexedDB = prevIdb;
      if (prevRange === undefined) delete globalThis.IDBKeyRange;
      else globalThis.IDBKeyRange = prevRange;
    },
  };
}
