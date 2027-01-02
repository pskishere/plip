/**
 * Defensive polyfills for ES2023-2025 / WHATWG APIs used by third-party book parsers
 * and dependencies (e.g. pdfjs-dist, foliate-js, zod) on older macOS / iOS / Android WebViews.
 */
export function installLegacyPolyfills(root: Record<string, unknown> = globalThis as Record<string, unknown>): void {
  const UrlCtor = root.URL as (typeof URL & {
    parse?: (url: string | URL, base?: string | URL) => URL | null;
    canParse?: (url: string | URL, base?: string | URL) => boolean;
  }) | undefined;

  if (UrlCtor) {
    if (typeof UrlCtor.parse !== 'function') {
      Object.defineProperty(UrlCtor, 'parse', {
        configurable: true,
        writable: true,
        value(url: string | URL, base?: string | URL): URL | null {
          try {
            return base === undefined ? new UrlCtor(url) : new UrlCtor(url, base);
          } catch {
            return null;
          }
        },
      });
    }
    if (typeof UrlCtor.canParse !== 'function') {
      Object.defineProperty(UrlCtor, 'canParse', {
        configurable: true,
        writable: true,
        value(url: string | URL, base?: string | URL): boolean {
          try {
            if (base === undefined) new UrlCtor(url);
            else new UrlCtor(url, base);
            return true;
          } catch {
            return false;
          }
        },
      });
    }
  }

  const PromiseCtor = root.Promise as (typeof Promise & {
    withResolvers?: <T>() => {
      promise: Promise<T>;
      resolve: (value: T | PromiseLike<T>) => void;
      reject: (reason?: unknown) => void;
    };
  }) | undefined;

  if (PromiseCtor && typeof PromiseCtor.withResolvers !== 'function') {
    Object.defineProperty(PromiseCtor, 'withResolvers', {
      configurable: true,
      writable: true,
      value<T>() {
        let resolve!: (value: T | PromiseLike<T>) => void;
        let reject!: (reason?: unknown) => void;
        const promise = new PromiseCtor<T>((res, rej) => {
          resolve = res;
          reject = rej;
        });
        return { promise, resolve, reject };
      },
    });
  }

  const ObjectCtor = root.Object as (typeof Object & {
    hasOwn?: (o: object, v: PropertyKey) => boolean;
    groupBy?: <K extends PropertyKey, T>(
      items: Iterable<T>,
      keySelector: (item: T, index: number) => K,
    ) => Partial<Record<K, T[]>>;
  }) | undefined;

  if (ObjectCtor) {
    if (typeof ObjectCtor.hasOwn !== 'function') {
      Object.defineProperty(ObjectCtor, 'hasOwn', {
        configurable: true,
        writable: true,
        value(obj: object, prop: PropertyKey): boolean {
          if (obj === null || obj === undefined) {
            throw new TypeError('Cannot convert undefined or null to object');
          }
          return Object.prototype.hasOwnProperty.call(Object(obj), prop);
        },
      });
    }
    if (typeof ObjectCtor.groupBy !== 'function') {
      Object.defineProperty(ObjectCtor, 'groupBy', {
        configurable: true,
        writable: true,
        value<K extends PropertyKey, T>(
          items: Iterable<T>,
          keySelector: (item: T, index: number) => K,
        ): Record<K, T[]> {
          const result = Object.create(null) as Record<K, T[]>;
          let index = 0;
          for (const item of items) {
            const key = keySelector(item, index++);
            if (Object.prototype.hasOwnProperty.call(result, key)) {
              result[key].push(item);
            } else {
              result[key] = [item];
            }
          }
          return result;
        },
      });
    }
  }

  const MapCtor = root.Map as (typeof Map & {
    groupBy?: <K, T>(
      items: Iterable<T>,
      keySelector: (item: T, index: number) => K,
    ) => Map<K, T[]>;
  }) | undefined;

  if (MapCtor && typeof MapCtor.groupBy !== 'function') {
    Object.defineProperty(MapCtor, 'groupBy', {
      configurable: true,
      writable: true,
      value<K, T>(items: Iterable<T>, keySelector: (item: T, index: number) => K): Map<K, T[]> {
        const result = new MapCtor<K, T[]>();
        let index = 0;
        for (const item of items) {
          const key = keySelector(item, index++);
          const list = result.get(key);
          if (list) list.push(item);
          else result.set(key, [item]);
        }
        return result;
      },
    });
  }

  const ArrayCtor = root.Array as typeof Array | undefined;
  if (ArrayCtor?.prototype) {
    const proto = ArrayCtor.prototype as unknown as Record<string, unknown>;
    if (typeof proto.at !== 'function') {
      Object.defineProperty(proto, 'at', {
        configurable: true,
        writable: true,
        value<T>(this: T[], index: number): T | undefined {
          const len = this.length;
          const relative = Math.trunc(index) || 0;
          const k = relative >= 0 ? relative : len + relative;
          return k >= 0 && k < len ? this[k] : undefined;
        },
      });
    }
    if (typeof proto.findLast !== 'function') {
      Object.defineProperty(proto, 'findLast', {
        configurable: true,
        writable: true,
        value<T>(this: T[], predicate: (value: T, index: number, array: T[]) => unknown, thisArg?: unknown): T | undefined {
          for (let i = this.length - 1; i >= 0; i -= 1) {
            const value = this[i];
            if (predicate.call(thisArg, value, i, this)) return value;
          }
          return undefined;
        },
      });
    }
    if (typeof proto.findLastIndex !== 'function') {
      Object.defineProperty(proto, 'findLastIndex', {
        configurable: true,
        writable: true,
        value<T>(this: T[], predicate: (value: T, index: number, array: T[]) => unknown, thisArg?: unknown): number {
          for (let i = this.length - 1; i >= 0; i -= 1) {
            if (predicate.call(thisArg, this[i], i, this)) return i;
          }
          return -1;
        },
      });
    }
    if (typeof proto.toSorted !== 'function') {
      Object.defineProperty(proto, 'toSorted', {
        configurable: true,
        writable: true,
        value<T>(this: T[], compareFn?: (a: T, b: T) => number): T[] {
          return [...this].sort(compareFn);
        },
      });
    }
    if (typeof proto.toReversed !== 'function') {
      Object.defineProperty(proto, 'toReversed', {
        configurable: true,
        writable: true,
        value<T>(this: T[]): T[] {
          return [...this].reverse();
        },
      });
    }
  }

  const SetCtor = root.Set as typeof Set | undefined;
  if (SetCtor?.prototype) {
    const proto = SetCtor.prototype as unknown as Record<string, unknown>;
    if (typeof proto.union !== 'function') {
      Object.defineProperty(proto, 'union', {
        configurable: true,
        writable: true,
        value<T>(this: Set<T>, other: { keys?: () => IterableIterator<T> } & Partial<Iterable<T>>): Set<T> {
          const out = new SetCtor<T>(this);
          const iterable = typeof other?.keys === 'function'
            ? other.keys()
            : (other as Iterable<T>);
          for (const item of iterable) out.add(item);
          return out;
        },
      });
    }
  }
}

installLegacyPolyfills();
