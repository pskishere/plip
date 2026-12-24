import { uid } from '../../../lib/utils';
import { formatDate } from '../../../lib/i18n';

export interface OpenTab {
  key: string;
  conversationId: string | null;
  draft: string;
  unread: boolean;
  running: boolean;
  liveSteps: import('../../../types/book').AgentToolStep[];
  liveContent: string;
  pendingQueue: Array<{ id: string; content: string; mode: 'steer' | 'queue' }>;
  editingMessageId: string | null;
  previousDraft: string;
}

export const TAB_LIMIT = 8;
export const EMPTY_MESSAGES: readonly import('../../../types/book').AgentMessage[] = [];
export const RESIZE_EDGES: import('../windowGeometry').AgentWindowEdge[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

export function formatShortBookTitle(raw: string, max = 14): string {
  const base = raw.replace(/\s*[（(][^）)]*[）)]?\s*$/, '').trim() || raw.trim();
  return base.length > max ? `${base.slice(0, max).trimEnd()}…` : base;
}

export function createEmptyTab(): OpenTab {
  return {
    key: uid('atab'),
    conversationId: null,
    draft: '',
    unread: false,
    running: false,
    liveSteps: [],
    liveContent: '',
    pendingQueue: [],
    editingMessageId: null,
    previousDraft: '',
  };
}

export function formatHistoryTime(ts: number): string {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  return formatDate(d, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}
