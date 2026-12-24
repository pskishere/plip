/**
 * Typed host domain event bus for Plip's extensible kernel.
 *
 * Privacy-first by default: any event carrying `isPrivate === true` is suppressed for
 * listeners unless the subscriber explicitly opts into `{ allowPrivate: true }` (reserved
 * for trusted host internals). Every listener executes inside an isolated try/catch so a
 * faulty plugin never disrupts core reading, library, or sync flows.
 */

export interface HostEventMap {
  'book:imported': {
    bookId: string;
    title: string;
    format: string;
    isPrivate?: boolean;
  };
  'book:opened': {
    bookId: string;
    title: string;
    format: string;
    isPrivate?: boolean;
  };
  'book:closed': {
    bookId: string;
    isPrivate?: boolean;
  };
  'book:deleted': {
    bookIds: ReadonlyArray<string>;
    isPrivate?: boolean;
  };
  'reading:progress': {
    bookId: string;
    chapterIndex: number;
    progress: number;
    isPrivate?: boolean;
  };
  'annotation:created': {
    bookId: string;
    annotationId: string;
    isPrivate?: boolean;
  };
  'annotation:updated': {
    bookId: string;
    annotationId: string;
    isPrivate?: boolean;
  };
  'annotation:deleted': {
    bookId: string;
    annotationId: string;
    isPrivate?: boolean;
  };
  'plugin:toggled': {
    pluginId: string;
    enabled: boolean;
  };
}

export type HostEventName = keyof HostEventMap;
export type HostEventHandler<K extends HostEventName> = (payload: Readonly<HostEventMap[K]>) => void;

export interface HostEventSubscribeOptions {
  /**
   * When false (default), events carrying `isPrivate: true` are never delivered to this
   * listener. Only trusted host-internal consumers should opt in.
   */
  allowPrivate?: boolean;
}

interface SubscriptionRecord {
  handler: (payload: unknown) => void;
  allowPrivate: boolean;
}

function isPrivatePayload(payload: unknown): boolean {
  return Boolean(
    payload
      && typeof payload === 'object'
      && (payload as { isPrivate?: unknown }).isPrivate === true,
  );
}

export class HostEventBus {
  private readonly listeners = new Map<HostEventName, Set<SubscriptionRecord>>();
  private readonly onError?: (event: HostEventName, error: unknown) => void;

  constructor(options?: { onError?: (event: HostEventName, error: unknown) => void }) {
    this.onError = options?.onError;
  }

  on<K extends HostEventName>(
    event: K,
    handler: HostEventHandler<K>,
    options?: HostEventSubscribeOptions,
  ): () => void {
    const record: SubscriptionRecord = {
      handler: handler as (payload: unknown) => void,
      allowPrivate: options?.allowPrivate === true,
    };
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(record);
    return () => {
      const current = this.listeners.get(event);
      if (!current) return;
      current.delete(record);
      if (current.size === 0) this.listeners.delete(event);
    };
  }

  once<K extends HostEventName>(
    event: K,
    handler: HostEventHandler<K>,
    options?: HostEventSubscribeOptions,
  ): () => void {
    let disposed = false;
    const unsubscribe = this.on(
      event,
      (payload) => {
        if (disposed) return;
        disposed = true;
        unsubscribe();
        handler(payload);
      },
      options,
    );
    return () => {
      disposed = true;
      unsubscribe();
    };
  }

  emit<K extends HostEventName>(event: K, payload: HostEventMap[K]): void {
    const set = this.listeners.get(event);
    if (!set || set.size === 0) return;
    const isPrivate = isPrivatePayload(payload);
    const frozen = Object.freeze({ ...payload });
    for (const record of [...set]) {
      if (isPrivate && !record.allowPrivate) continue;
      try {
        record.handler(frozen);
      } catch (error) {
        if (this.onError) {
          this.onError(event, error);
        } else {
          console.error(`[HostEventBus:${event}] listener error:`, error);
        }
      }
    }
  }

  listenerCount(event?: HostEventName): number {
    if (event) return this.listeners.get(event)?.size ?? 0;
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }

  clear(): void {
    this.listeners.clear();
  }
}

/** Singleton domain event bus shared across the Plip host kernel. */
export const plipHostEvents = new HostEventBus();
