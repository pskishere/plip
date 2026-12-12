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

const CONVERSATIONS_KEY = 'plip.reader.agent-conversations.v1';
const MAX_CONVERSATIONS = 50;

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
}
