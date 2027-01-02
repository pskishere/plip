import { invoke } from '@tauri-apps/api/core';
import type { AgentMessage } from '../../types/book';
import { isTauriApp } from '../native/tauriBridge';
import { getAgentHistory } from '../storage/db';
import { uid } from '../utils';
import { sanitizeAgentMessagesForStorage } from './conversationSanitizer';

export interface AgentConversationRecord {
  id: string;
  title: string;
  messages: AgentMessage[];
  createdAt: number;
  updatedAt: number;
}

export const CONVERSATIONS_KEY = 'plip.reader.agent-conversations.v1';
export const CONVERSATIONS_DELETED_KEY = 'plip.reader.agent-conversations.deleted.v1';
const MAX_CONVERSATIONS = 50;
const MAX_MESSAGES = 60;
const MAX_TOMBSTONES = 200;

/** One conversation as it travels between devices: its revision and body, or `null` when deleted. */
export interface SyncedConversation {
  revision: number;
  data: string | null;
}

/** The file that carries the conversations of every device. */
export interface SyncedConversationsFile {
  version: 1;
  items: Record<string, SyncedConversation>;
}

function pruneConversationTombstones(tombstones: Record<string, number>): Record<string, number> {
  const entries = Object.entries(tombstones)
    .filter(([id, at]) => Boolean(id) && typeof at === 'number' && Number.isFinite(at))
    .map(([id, at]): [string, number] => [id, Math.max(0, Math.trunc(at))])
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, MAX_TOMBSTONES);
  return Object.fromEntries(entries);
}

function parseConversationTombstones(raw: string | null | undefined): Record<string, number> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const tombstones: Record<string, number> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!id || typeof value !== 'number' || !Number.isFinite(value)) continue;
      tombstones[id] = Math.max(0, Math.trunc(value));
    }
    return pruneConversationTombstones(tombstones);
  } catch {
    return {};
  }
}

/** Turn the conversations (and local deletion tombstones) this device holds into the cloud wire shape. */
export function conversationsToSynced(
  raw: string | null,
  deletedRaw?: string | null,
): Record<string, SyncedConversation> {
  let parsed: unknown = [];
  try { parsed = raw ? JSON.parse(raw) : []; } catch { parsed = []; }
  const items: Record<string, SyncedConversation> = {};
  if (Array.isArray(parsed)) {
    for (const value of parsed) {
      if (!value || typeof value !== 'object') continue;
      const record = value as { id?: unknown; updatedAt?: unknown };
      if (typeof record.id !== 'string' || !record.id) continue;
      const revision = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
        ? Math.max(0, Math.trunc(record.updatedAt))
        : 0;
      items[record.id] = { revision, data: JSON.stringify(value) };
    }
  }
  const tombstones = parseConversationTombstones(deletedRaw);
  for (const [id, deletedAt] of Object.entries(tombstones)) {
    const live = items[id];
    if (!live || deletedAt >= live.revision) {
      items[id] = { revision: deletedAt, data: null };
    }
  }
  return items;
}

/**
 * Merge the conversations of two devices.
 *
 * The higher `revision` wins. On equal `revision`, a tombstone (`data === null`)
 * wins over live data; if both sides are live and unequal, a deterministic
 * lexicographic tie-break prevents devices from trading updates back and forth.
 */
export function mergeConversations(
  local: Record<string, SyncedConversation>,
  remote: Record<string, SyncedConversation>,
): { merged: Record<string, SyncedConversation>; changed: boolean } {
  const merged: Record<string, SyncedConversation> = {};
  for (const [id, item] of Object.entries(remote)) {
    if (!id || !item || typeof item !== 'object') continue;
    merged[id] = {
      revision: typeof item.revision === 'number' && Number.isFinite(item.revision) ? item.revision : 0,
      data: item.data ?? null,
    };
  }
  let changed = false;
  const ids = new Set([...Object.keys(local), ...Object.keys(merged)]);
  for (const id of ids) {
    const rawHere = local[id];
    if (!rawHere) continue;
    const here: SyncedConversation = {
      revision: typeof rawHere.revision === 'number' && Number.isFinite(rawHere.revision) ? rawHere.revision : 0,
      data: rawHere.data ?? null,
    };
    const there = merged[id];
    if (!there || here.revision > there.revision) {
      merged[id] = here;
      changed = true;
    } else if (here.revision === there.revision && here.data !== there.data) {
      if (here.data === null) {
        merged[id] = here;
        changed = true;
      } else if (there.data !== null && here.data > there.data) {
        merged[id] = here;
        changed = true;
      }
    }
  }
  return { merged, changed };
}

/** Turn the merged cloud file back into the live list this device stores. */
export function conversationsFromSynced(items: Record<string, SyncedConversation>): AgentConversationRecord[] {
  const records: AgentConversationRecord[] = [];
  for (const item of Object.values(items)) {
    if (!item || item.data == null) continue;
    try {
      const value = JSON.parse(item.data) as AgentConversationRecord;
      if (value && typeof value.id === 'string') records.push(value);
    } catch { /* one bad record does not drop the rest */ }
  }
  return records
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, MAX_CONVERSATIONS)
    .map((record) => ({
      ...record,
      messages: sanitizeAgentMessagesForStorage(
        (Array.isArray(record.messages) ? record.messages : []).slice(-MAX_MESSAGES),
      ),
    }));
}

/** Extract deletion tombstones from the merged cloud file, pruned to the latest 200 entries. */
export function conversationTombstonesFromSynced(
  items: Record<string, SyncedConversation>,
): Record<string, number> {
  const tombstones: Record<string, number> = {};
  for (const [id, item] of Object.entries(items)) {
    if (!id || !item || item.data != null) continue;
    const revision = typeof item.revision === 'number' && Number.isFinite(item.revision)
      ? Math.max(0, Math.trunc(item.revision))
      : 0;
    tombstones[id] = revision;
  }
  return pruneConversationTombstones(tombstones);
}

export function deriveConversationTitle(messages: AgentMessage[]): string {
  const firstUser = messages.find((m) => m.role === 'user' && m.content.trim());
  if (!firstUser) return '新对话';
  const clean = firstUser.content.replace(/\s+/g, ' ').trim();
  return clean.length > 48 ? clean.slice(0, 48) + '…' : clean;
}

export async function loadAgentConversations(): Promise<AgentConversationRecord[]> {
  try {
    let raw: string | null = null;
    if (isTauriApp()) {
      raw = await invoke<string | null>('db_get_kv', { key: CONVERSATIONS_KEY });
    } else if (typeof window !== 'undefined' && window.localStorage) {
      raw = window.localStorage.getItem(CONVERSATIONS_KEY);
    }

    if (raw) {
      const parsed = JSON.parse(raw) as AgentConversationRecord[];
      if (Array.isArray(parsed)) {
        return parsed.sort((a, b) => b.updatedAt - a.updatedAt);
      }
    }

    // One-time seamless migration from legacy single-thread history
    const legacy = await getAgentHistory();
    if (legacy.length > 0) {
      const migrated: AgentConversationRecord = {
        id: uid('conv'),
        title: deriveConversationTitle(legacy),
        messages: legacy,
        createdAt: legacy[0]?.createdAt ?? Date.now(),
        updatedAt: legacy[legacy.length - 1]?.createdAt ?? Date.now(),
      };
      await saveAgentConversations([migrated]);
      return [migrated];
    }
  } catch {
    // ignore parse errors
  }
  return [];
}

function updateTombstonesForSave(
  prevRaw: string | null,
  deletedRaw: string | null,
  conversations: AgentConversationRecord[],
  now = Date.now(),
): Record<string, number> {
  const prevById = new Map<string, number>();
  if (prevRaw) {
    try {
      const parsed = JSON.parse(prevRaw) as unknown;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || typeof item !== 'object') continue;
          const record = item as { id?: unknown; updatedAt?: unknown };
          if (typeof record.id !== 'string' || !record.id) continue;
          const updatedAt = typeof record.updatedAt === 'number' && Number.isFinite(record.updatedAt)
            ? Math.max(0, Math.trunc(record.updatedAt))
            : 0;
          prevById.set(record.id, Math.max(prevById.get(record.id) ?? 0, updatedAt));
        }
      }
    } catch {
      // Ignore malformed stored conversations.
    }
  }

  const tombstones = parseConversationTombstones(deletedRaw);
  const presentUpdatedAt = new Map<string, number>();
  for (const conv of conversations) {
    if (!conv || typeof conv.id !== 'string' || !conv.id) continue;
    const updatedAt = typeof conv.updatedAt === 'number' && Number.isFinite(conv.updatedAt)
      ? Math.max(0, Math.trunc(conv.updatedAt))
      : 0;
    presentUpdatedAt.set(conv.id, Math.max(presentUpdatedAt.get(conv.id) ?? 0, updatedAt));
  }

  for (const [prevId, prevUpdatedAt] of prevById) {
    if (!presentUpdatedAt.has(prevId)) {
      const deletedAt = Math.max(now, prevUpdatedAt + 1);
      tombstones[prevId] = Math.max(tombstones[prevId] ?? 0, deletedAt);
    }
  }

  for (const [id, updatedAt] of presentUpdatedAt) {
    if (id in tombstones && updatedAt > tombstones[id]) {
      delete tombstones[id];
    }
  }

  return pruneConversationTombstones(tombstones);
}

let pendingNativeConversationSave: Promise<void> = Promise.resolve();

export async function saveAgentConversations(
  conversations: AgentConversationRecord[]
): Promise<void> {
  const trimmed = [...conversations]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_CONVERSATIONS)
    .map((c) => ({
      ...c,
      messages: sanitizeAgentMessagesForStorage(
        (Array.isArray(c.messages) ? c.messages : []).slice(-MAX_MESSAGES),
      ),
    }));
  const payload = JSON.stringify(trimmed);
  try {
    if (isTauriApp()) {
      const run = pendingNativeConversationSave.then(async () => {
        const [prevRaw, deletedRaw] = await Promise.all([
          invoke<string | null>('db_get_kv', { key: CONVERSATIONS_KEY }),
          invoke<string | null>('db_get_kv', { key: CONVERSATIONS_DELETED_KEY }),
        ]);
        const tombstones = updateTombstonesForSave(prevRaw, deletedRaw, conversations);
        await invoke('db_set_kv', { key: CONVERSATIONS_KEY, value: payload });
        await invoke('db_set_kv', { key: CONVERSATIONS_DELETED_KEY, value: JSON.stringify(tombstones) });
      });
      pendingNativeConversationSave = run.catch(() => {});
      await run;
    } else if (typeof window !== 'undefined' && window.localStorage) {
      const prevRaw = window.localStorage.getItem(CONVERSATIONS_KEY);
      const deletedRaw = window.localStorage.getItem(CONVERSATIONS_DELETED_KEY);
      const tombstones = updateTombstonesForSave(prevRaw, deletedRaw, conversations);
      window.localStorage.setItem(CONVERSATIONS_KEY, payload);
      window.localStorage.setItem(CONVERSATIONS_DELETED_KEY, JSON.stringify(tombstones));
    }
  } catch {
    // ignore storage errors
  }
  // Ask for a sync, so a chat started here reaches the other device. One turn
  // writes several times, so the request waits a moment and fires once.
  requestConversationSync();
}

let conversationSyncTimer: number | undefined;

function requestConversationSync() {
  if (
    typeof window === 'undefined'
    || typeof window.setTimeout !== 'function'
    || typeof window.dispatchEvent !== 'function'
  ) {
    return;
  }
  if (conversationSyncTimer !== undefined) window.clearTimeout?.(conversationSyncTimer);
  conversationSyncTimer = window.setTimeout(() => {
    conversationSyncTimer = undefined;
    window.dispatchEvent(new CustomEvent('plip:request-cloud-sync', { detail: { notifyPeers: true } }));
  }, 1500);
}
