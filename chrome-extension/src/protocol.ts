import type { WebCaptureSnapshot } from '../../src/lib/web/webTypes';

export const SESSION_KEY_PREFIX = 'plip_ext_session:';
export const PENDING_NAV_KEY_PREFIX = 'plip_ext_pending_nav:';
export const SETTINGS_STORAGE_KEY = 'plip_ext_reader_settings_v1';
export const AI_SETTINGS_STORAGE_KEY = 'plip_ext_ai_settings_v1';
export const HISTORY_STORAGE_KEY = 'plip_ext_reading_history_v1';

export interface ExtensionReaderSession {
  key: string;
  tabId: number;
  snapshot: WebCaptureSnapshot;
  selectionOnly: boolean;
  createdAt: number;
}

export interface ExtensionHistoryEntry {
  bookId: string;
  title: string;
  url: string;
  domain: string;
  author?: string;
  chapterIndex: number;
  blockIndex: number;
  scrollRatio: number;
  annotationCount: number;
  lastReadAt: number;
}

export type ExtensionDisplayMode = 'overlay' | 'tab';

export type ExtensionMessage =
  | { type: 'plip:get-session'; sessionKey: string }
  | { type: 'plip:refresh-session'; sessionKey: string }
  | { type: 'plip:overlay-ready'; sessionKey: string }
  | { type: 'plip:close-overlay' }
  | { type: 'plip:start-picker'; sessionKey?: string }
  | { type: 'plip:element-picked' }
  | { type: 'plip:open-in-tab'; sessionKey: string; selectionOnly?: boolean }
  | { type: 'plip:fallback-open-tab'; sessionKey: string }
  | { type: 'plip:fetch-page-image'; url: string }
  | { type: 'plip:navigate-page'; url: string };

export type ExtensionMessageResponse =
  | { ok: true; session?: ExtensionReaderSession; dataUrl?: string | null }
  | { ok: false; error: string };
