// A fake cloud for the desktop task queue.
//
// The real app keeps its queue in a single key-value entry that every device
// syncs through Google Drive or Dropbox. A test of the phone-to-desktop
// handoff therefore needs two devices that share a cloud but keep their own
// local copy, and a way to move the cloud forward. This harness provides
// exactly that: each device gets its own storage, and `exchange` merges the
// queue entry the same way the real sync does.
//
// It lives beside the code it exercises rather than in a test file so that
// several test files can share one description of the system under test.

import { setKvBackendOverride, type KvBackend } from '../storage/db.ts';
import { setRuntimePlatformOverride, type RuntimePlatform } from '../native/tauriBridge.ts';
import {
  mergeDesktopComputeJobStores,
  normalizeDesktopComputeJobStore,
  type DesktopComputeJobStore,
} from './desktopComputeJobsCore.ts';


/**
 * An EventSource built on Node's fetch, so the device bus can run in a test.
 *
 * The bus is the live signalling channel between the phone and the desktop:
 * the phone announces a job, the desktop answers with progress. Node has no
 * EventSource, so this provides the same interface over a streaming fetch.
 */
export class NodeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;

  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;

  private readonly controller = new AbortController();
  private readonly listeners = new Map<string, Set<(event: Event) => void>>();
  readyState = NodeEventSource.CONNECTING;

  readonly url: string;

  constructor(url: string) {
    this.url = url;
    void this.run();
  }

  private async run(): Promise<void> {
    try {
      const response = await fetch(this.url, { signal: this.controller.signal });
      if (!response.ok || !response.body) {
        this.readyState = NodeEventSource.CLOSED;
        this.onerror?.();
        return;
      }
      this.readyState = NodeEventSource.OPEN;
      this.onopen?.();
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          this.dispatchChunk(chunk);
          boundary = buffer.indexOf('\n\n');
        }
      }
      this.readyState = NodeEventSource.CLOSED;
    } catch {
      if (this.readyState !== NodeEventSource.CLOSED) {
        this.readyState = NodeEventSource.CLOSED;
        this.onerror?.();
      }
    }
  }

  private dispatchChunk(chunk: string): void {
    let eventName = 'message';
    const dataLines: string[] = [];
    for (const line of chunk.split('\n')) {
      if (line.startsWith('event:')) eventName = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (dataLines.length === 0) return;
    const event = new MessageEvent(eventName, { data: dataLines.join('\n') });
    this.onmessage?.(event);
    for (const listener of this.listeners.get(eventName) ?? []) listener(event);
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  close(): void {
    this.readyState = NodeEventSource.CLOSED;
    this.controller.abort();
  }
}

export const DESKTOP_COMPUTE_JOBS_KEY = 'desktop_compute_jobs_v1';

/**
 * A window-like event target.
 *
 * The queue announces itself through DOM events, so a test needs somewhere
 * to dispatch them. The real app has `window`; a test does not, so this
 * stands in and is installed as the global for the duration of a scenario.
 */
export class FakeWindow {
  private readonly listeners = new Map<string, Set<(event: Event) => void>>();

  addEventListener(type: string, listener: (event: Event) => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(listener);
  }

  removeEventListener(type: string, listener: (event: Event) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  dispatchEvent(event: Event): boolean {
    for (const listener of [...(this.listeners.get(event.type) ?? [])]) listener(event);
    return true;
  }

  /** Every event of one type seen so far, in order. */
  eventsOfType(type: string): Event[] {
    return this.seen.filter((event) => event.type === type);
  }

  /** Every `plip:request-cloud-sync` event seen so far, in order. */
  cloudSyncRequests(): { notifyPeers?: boolean; jobEvent?: { type: string; payload: Record<string, unknown> } }[] {
    return this.seen
      .filter((event) => event.type === 'plip:request-cloud-sync')
      .map((event) => (event as CustomEvent).detail as never);
  }

  readonly seen: Event[] = [];

  install(): void {
    const original = globalThis.window;
    const self = this;
    globalThis.window = {
      addEventListener: (type: string, listener: (event: Event) => void) =>
        self.addEventListener(type, listener),
      removeEventListener: (type: string, listener: (event: Event) => void) =>
        self.removeEventListener(type, listener),
      dispatchEvent: (event: Event) => {
        self.seen.push(event);
        return self.dispatchEvent(event);
      },
      location: { hostname: '127.0.0.1' },
      navigator: { onLine: true, userAgent: 'node-test' },
    } as unknown as Window & typeof globalThis;
    this.restore = () => {
      globalThis.window = original;
    };
  }

  private restore: (() => void) | null = null;

  uninstall(): void {
    this.restore?.();
    this.restore = null;
  }
}

/** One simulated device: its own local view of the queue. */
export class FakeDevice {
  private readonly local = new Map<string, unknown>();

  readonly name: string;
  readonly platform: RuntimePlatform;

  constructor(name: string, platform: RuntimePlatform) {
    this.name = name;
    this.platform = platform;
  }

  backend(): KvBackend {
    return {
      get: async (key) => this.local.get(key),
      set: async (key, value) => {
        this.local.set(key, value);
      },
    };
  }

  /** Install this device as the active runtime for the code under test. */
  activate(): void {
    setKvBackendOverride(this.backend());
    setRuntimePlatformOverride(this.platform);
  }

  readQueue(): DesktopComputeJobStore {
    return normalizeDesktopComputeJobStore(this.local.get(DESKTOP_COMPUTE_JOBS_KEY));
  }

  writeQueue(store: DesktopComputeJobStore): void {
    this.local.set(DESKTOP_COMPUTE_JOBS_KEY, store);
  }
}

/**
 * The shared cloud. Devices push their local queue into it and pull the
 * merged result back, which is what the real sync does with the same
 * per-job merge rule.
 */
export class FakeCloud {
  private store: DesktopComputeJobStore = { updatedAt: 0, jobs: [] };

  push(device: FakeDevice): void {
    this.store = mergeDesktopComputeJobStores(this.store, device.readQueue(), Date.now());
  }

  pull(device: FakeDevice): void {
    device.writeQueue(this.store);
  }

  /** Exchange both ways, the way a round of cloud sync does. */
  exchange(device: FakeDevice): void {
    this.push(device);
    this.pull(device);
  }

  snapshot(): DesktopComputeJobStore {
    return this.store;
  }
}

/** Install a device (and its window) as the active runtime. */
export function activateDevice(device: FakeDevice, fakeWindow: FakeWindow): void {
  device.activate();
  fakeWindow.install();
}

/** Undo whatever `activateDevice` set up. */
export function deactivateDevice(): void {
  setKvBackendOverride(null);
  setRuntimePlatformOverride(null);
}
