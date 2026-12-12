import { useEffect, useState } from 'react';

export type SettingsChange<T> = Partial<T> | ((current: T) => Partial<T>);
type SettingsError = (error: unknown, operation: 'load' | 'save') => void;

function applyChange<T extends object>(current: T, change: SettingsChange<T>): T {
  const patch = typeof change === 'function' ? change(current) : change;
  const keys = Object.keys(patch) as (keyof T)[];
  return keys.some(key => !Object.is(current[key], patch[key])) ? { ...current, ...patch } : current;
}

export function createSettingsStore<T extends object>(
  defaults: T,
  read: () => Promise<T>,
  write: (settings: T) => Promise<void>,
  publish: (settings: T) => void,
  onError: SettingsError,
) {
  let current = defaults;
  let stored: T | undefined;
  let loading: Promise<void> | undefined;
  let writing = false;
  const changesBeforeLoad: SettingsChange<T>[] = [];

  async function saveLatest() {
    if (!stored || writing) return;
    writing = true;
    try {
      while (current !== stored) {
        const snapshot: T = current;
        try {
          await write(snapshot);
          stored = snapshot;
        } catch (error) {
          if (snapshot === current) {
            onError(error, 'save');
            return;
          }
        }
      }
    } finally {
      writing = false;
    }
  }

  function load() {
    if (stored) return Promise.resolve();
    loading ??= Promise.resolve()
      .then(read)
      .then(saved => {
        stored = saved;
        current = changesBeforeLoad.reduce<T>(applyChange, saved);
        changesBeforeLoad.length = 0;
        publish(current);
        void saveLatest();
      })
      .catch(error => onError(error, changesBeforeLoad.length ? 'save' : 'load'))
      .finally(() => { loading = undefined; });
    return loading;
  }

  // Updaters must be pure because changes made during startup are replayed on the saved settings.
  function update(change: SettingsChange<T>): T {
    const next = applyChange(current, change);
    if (!stored) changesBeforeLoad.push(change);
    if (next !== current) {
      current = next;
      publish(current);
    }
    if (stored) void saveLatest();
    else void load();
    return current;
  }

  function reload() {
    if (writing) return Promise.resolve();
    return Promise.resolve()
      .then(read)
      .then(saved => {
        stored = saved;
        current = changesBeforeLoad.reduce<T>(applyChange, saved);
        changesBeforeLoad.length = 0;
        publish(current);
      })
      .catch(error => onError(error, 'load'));
  }

  return { load, reload, update };
}

export function usePersistedSettings<T extends object>(
  defaults: T,
  read: () => Promise<T>,
  write: (settings: T) => Promise<void>,
  onError: SettingsError,
) {
  const [value, setValue] = useState(defaults);
  const [store] = useState(() => createSettingsStore(defaults, read, write, setValue, onError));
  useEffect(() => { void store.load(); }, [store]);
  return [value, store.update, store.reload] as const;
}
