import { invoke } from '@tauri-apps/api/core';
import type { AgentMessage } from '../../types/book';
import { isTauriApp } from '../native/tauriBridge';
import { getAgentHistory } from '../storage/db';
import { uid } from '../utils';

export interface AgentConversationRecord {
  id: string;
  title: string;
  messages: AgentMessage[];
  createdAt: number;
  updatedAt: number;
}

export const CONVERSATIONS_KEY = 'plip.reader.agent-conversations.v1';
const MAX_CONVERSATIONS = 50;
const MAX_MESSAGES = 60;

/** One conversation as it travels between devices: its id, its time, its body. */
export interface SyncedConversation {
  revision: number;
  data: string;
}

/** The file that carries the conversations of every device. */
export interface SyncedConversationsFile {
  version: 1;
  items: Record<string, SyncedConversation>;
}

/** Turn the conversations this device holds into the shape the cloud file uses. */
export function conversationsToSynced(raw: string | null): Record<string, SyncedConversation> {
  let parsed: unknown = [];
  try { parsed = raw ? JSON.parse(raw) : []; } catch { parsed = []; }
  const items: Record<string, SyncedConversation> = {};
  if (!Array.isArray(parsed)) return items;
  for (const value of parsed) {
    if (!value || typeof value !== 'object') continue;
    const record = value as { id?: unknown; updatedAt?: unknown };
    if (typeof record.id !== 'string' || !record.id) continue;
    const revision = typeof record.updatedAt === 'number' ? record.updatedAt : 0;
    items[record.id] = { revision, data: JSON.stringify(value) };
  }
  return items;
}

/**
 * Merge the conversations of two devices.
 *
 * The newer `updatedAt` wins. The same timestamp with different bodies picks
 * one side and stays there, so the two devices cannot trade the conversation
 * back and forth forever.
 */
export function mergeConversations(
  local: Record<string, SyncedConversation>,
  remote: Record<string, SyncedConversation>,
): { merged: Record<string, SyncedConversation>; changed: boolean } {
  const merged: Record<string, SyncedConversation> = { ...remote };
  let changed = false;
  const ids = new Set([...Object.keys(local), ...Object.keys(remote)]);
  for (const id of ids) {
    const here = local[id];
    const there = remote[id];
    if (!here) continue;
    if (!there || here.revision > there.revision) {
      merged[id] = here;
      changed = true;
    } else if (here.revision === there.revision && here.data !== there.data && here.data > there.data) {
      merged[id] = here;
      changed = true;
    }
  }
  return { merged, changed };
}

/** Turn the merged cloud file back into the list this device stores. */
export function conversationsFromSynced(items: Record<string, SyncedConversation>): AgentConversationRecord[] {
  const records: AgentConversationRecord[] = [];
  for (const item of Object.values(items)) {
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
      messages: (record.messages ?? []).slice(-MAX_MESSAGES).map(({ imageDataUrl: _img, ...rest }) => rest),
    }));
}

export function deriveConversationTitle(messages: AgentMessage[]): string {
  const firstUser = messages.find((m) => m.role === 'user' && m.content.trim());
  if (!firstUser) return '新对话';
  const clean = firstUser.content.replace(/\s+/g, ' ').trim();
  return clean.length > 22 ? clean.slice(0, 22) + '…' : clean;
}

export async function loadAgentConversations(): Promise<AgentConversationRecord[]> {
  try {
    let raw: string | null = null;
    if (isTauriApp()) {
      raw = await invoke<string | null>('db_get_kv', { key: CONVERSATIONS_KEY });
    } else if (typeof window !== 'undefined') {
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

export async function saveAgentConversations(
  conversations: AgentConversationRecord[]
): Promise<void> {
  const trimmed = [...conversations]
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, MAX_CONVERSATIONS)
    .map((c) => ({
      ...c,
      messages: c.messages.slice(-60).map(({ imageDataUrl: _img, ...rest }) => rest),
    }));
  const payload = JSON.stringify(trimmed);
  try {
    if (isTauriApp()) {
      await invoke('db_set_kv', { key: CONVERSATIONS_KEY, value: payload });
    } else if (typeof window !== 'undefined') {
      window.localStorage.setItem(CONVERSATIONS_KEY, payload);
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
  if (typeof window === 'undefined') return;
  if (conversationSyncTimer !== undefined) window.clearTimeout(conversationSyncTimer);
  conversationSyncTimer = window.setTimeout(() => {
    conversationSyncTimer = undefined;
    window.dispatchEvent(new CustomEvent('plip:request-cloud-sync', { detail: { notifyPeers: true } }));
  }, 1500);
}
