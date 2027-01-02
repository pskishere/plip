import type { WebCaptureSnapshot } from '../../src/lib/web/webTypes';
import {
  PENDING_NAV_KEY_PREFIX,
  SESSION_KEY_PREFIX,
  SETTINGS_STORAGE_KEY,
  type ExtensionMessage,
  type ExtensionMessageResponse,
  type ExtensionReaderSession,
} from './protocol';

const MENU_READ_PAGE = 'plip-read-page';
const MENU_READ_SELECTION = 'plip-read-selection';
const MENU_PICK_ELEMENT = 'plip-pick-element';
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_STORED_SESSIONS = 6;

interface OverlayGlobalApi {
  isAlive?(): boolean;
  isOpen(): boolean;
  open(readerUrl: string, sessionKey: string, paperBg?: string): void;
  markReady(sessionKey: string): void;
  close(): void;
  toast(message: string): void;
  fetchImageAsDataUrl(url: string): Promise<string | null>;
}

declare global {
  interface Window {
    __plipExtOverlay?: OverlayGlobalApi;
    __plipPickedElement?: Element | null;
  }
}

function isRestrictedUrl(url?: string): boolean {
  if (!url) return false;
  return /^(?:chrome|chrome-extension|edge|about|view-source|devtools):/i.test(url)
    || /^https?:\/\/chromewebstore\.google\.com\b/i.test(url)
    || /^https?:\/\/chrome\.google\.com\/webstore\b/i.test(url);
}

async function flashBadge(tabId: number, text: string, color: string): Promise<void> {
  try {
    await chrome.action.setBadgeBackgroundColor({ tabId, color });
    await chrome.action.setBadgeText({ tabId, text });
  } catch {
    // Tab may have closed.
  }
}

async function pruneOldSessions(): Promise<void> {
  try {
    const all = await chrome.storage.session.get<Record<string, unknown>>(null);
    const now = Date.now();
    const sessions: Array<{ key: string; createdAt: number }> = [];
    const toRemove: string[] = [];

    for (const [key, value] of Object.entries(all)) {
      if (!key.startsWith(SESSION_KEY_PREFIX)) continue;
      const item = value as Partial<ExtensionReaderSession> | null;
      const createdAt = typeof item?.createdAt === 'number' ? item.createdAt : 0;
      if (!createdAt || now - createdAt > SESSION_TTL_MS) {
        toRemove.push(key);
      } else {
        sessions.push({ key, createdAt });
      }
    }

    if (sessions.length > MAX_STORED_SESSIONS) {
      sessions.sort((a, b) => b.createdAt - a.createdAt);
      for (const stale of sessions.slice(MAX_STORED_SESSIONS)) {
        toRemove.push(stale.key);
      }
    }

    if (toRemove.length > 0) {
      await chrome.storage.session.remove(toRemove);
    }
  } catch {
    // Non-fatal cleanup error.
  }
}

async function ensureOverlayScript(tabId: number): Promise<void> {
  const [probe] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => Boolean(window.__plipExtOverlay?.isAlive?.()),
  });
  if (probe?.result) return;
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content-overlay.js'],
  });
}

async function isOverlayOpen(tabId: number): Promise<boolean> {
  try {
    const [probe] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => Boolean(window.__plipExtOverlay?.isOpen()),
    });
    return Boolean(probe?.result);
  } catch {
    return false;
  }
}

async function closeOverlayInTab(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        window.__plipExtOverlay?.close();
      },
    });
  } catch {
    // Tab may no longer be scriptable.
  }
}

async function markOverlayReadyInTab(tabId: number, sessionKey: string): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (key: string) => {
        window.__plipExtOverlay?.markReady(key);
      },
      args: [sessionKey],
    });
  } catch {
    // Ignore if tab closed.
  }
}

async function showPageToast(tabId: number, message: string): Promise<void> {
  try {
    await ensureOverlayScript(tabId);
    await chrome.scripting.executeScript({
      target: { tabId },
      func: (msg: string) => {
        window.__plipExtOverlay?.toast(msg);
      },
      args: [message],
    });
  } catch {
    await flashBadge(tabId, '!', '#d9534f');
  }
}

async function clearPickedElementInTab(tabId: number): Promise<void> {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        window.__plipPickedElement = null;
      },
    });
  } catch {
    // Ignore if tab closed.
  }
}

async function captureLiveSnapshot(tabId: number, preservePicked = false): Promise<WebCaptureSnapshot> {
  if (!preservePicked) {
    await clearPickedElementInTab(tabId);
  }
  const results = await chrome.scripting.executeScript<[], string>({
    target: { tabId },
    files: ['snapshot-collector.js'],
  });
  const raw = results?.[0]?.result;
  if (typeof raw !== 'string' || !raw) {
    throw new Error('未能采集当前网页内容');
  }
  if (raw.startsWith('ERR:')) {
    throw new Error(raw.slice(4) || '网页快照采集失败');
  }
  const parsed = JSON.parse(raw) as WebCaptureSnapshot;
  if (!parsed || typeof parsed.html !== 'string' || !parsed.html.trim()) {
    throw new Error('当前页面正文为空');
  }
  return parsed;
}

function createSessionKey(): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  return `${SESSION_KEY_PREFIX}${rand}`;
}

async function saveSession(session: ExtensionReaderSession): Promise<void> {
  await chrome.storage.session.set({ [session.key]: session });
  void pruneOldSessions();
}

async function loadSession(sessionKey: string): Promise<ExtensionReaderSession | null> {
  const result = await chrome.storage.session.get<Record<string, ExtensionReaderSession | undefined>>(sessionKey);
  return result[sessionKey] ?? null;
}

async function resolveStoredPaperBg(): Promise<string> {
  try {
    const stored = await chrome.storage.local.get<Record<string, { theme?: string; appAppearance?: string; darkPaperBg?: string } | undefined>>(
      SETTINGS_STORAGE_KEY,
    );
    const saved = stored[SETTINGS_STORAGE_KEY];
    const theme = saved?.theme ?? saved?.appAppearance;
    if (theme === 'sepia') return '#f5f1e8';
    if (theme === 'dark') {
      if (saved?.darkPaperBg === 'graphite') return '#2c2c2e';
      if (saved?.darkPaperBg === 'slate') return '#232832';
      return '#202020';
    }
    if (theme === 'light') return '#ffffff';
  } catch {
    // Fall back to neutral backdrop.
  }
  return '';
}

async function openReaderOverlayForTab(
  tab: chrome.tabs.Tab,
  options: { selectionOnly?: boolean; toggleIfOpen?: boolean; preservePicked?: boolean } = {},
): Promise<void> {
  const tabId = tab.id;
  if (typeof tabId !== 'number') return;

  if (isRestrictedUrl(tab.url)) {
    await flashBadge(tabId, '×', '#d9534f');
    return;
  }

  try {
    if (options.toggleIfOpen && await isOverlayOpen(tabId)) {
      await closeOverlayInTab(tabId);
      return;
    }

    const snapshot = await captureLiveSnapshot(tabId, Boolean(options.preservePicked));
    const selectionOnly = Boolean(options.selectionOnly && snapshot.selectedHtml);
    const sessionKey = createSessionKey();
    const session: ExtensionReaderSession = {
      key: sessionKey,
      tabId,
      snapshot,
      selectionOnly,
      createdAt: Date.now(),
    };
    await saveSession(session);

    await ensureOverlayScript(tabId);
    const [readerUrl, paperBg] = await Promise.all([
      Promise.resolve(
        chrome.runtime.getURL(`reader.html?session=${encodeURIComponent(sessionKey)}&mode=overlay`),
      ),
      resolveStoredPaperBg(),
    ]);

    await chrome.scripting.executeScript({
      target: { tabId },
      func: (url: string, key: string, bg: string) => {
        window.__plipExtOverlay?.open(url, key, bg);
      },
      args: [readerUrl, sessionKey, paperBg],
    });
    await chrome.action.setBadgeText({ tabId, text: '' });
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法在此页面启动 Plip 阅读模式';
    console.error('[Plip Extension] Failed to open reader overlay:', error);
    await showPageToast(tabId, `Plip：${message}`);
  }
}

async function startElementPickerInTab(tab: chrome.tabs.Tab): Promise<void> {
  const tabId = tab.id;
  if (typeof tabId !== 'number') return;

  if (isRestrictedUrl(tab.url)) {
    await flashBadge(tabId, '×', '#d9534f');
    return;
  }

  try {
    await ensureOverlayScript(tabId);
    await closeOverlayInTab(tabId);
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['element-picker.js'],
    });
    await showPageToast(tabId, 'Plip：点击要阅读的正文区域（按 Esc 取消）');
  } catch (error) {
    const message = error instanceof Error ? error.message : '无法在此页面启用区域点选';
    console.error('[Plip Extension] Failed to start element picker:', error);
    await showPageToast(tabId, `Plip：${message}`);
  }
}

async function setupContextMenus(): Promise<void> {
  try {
    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create({
      id: MENU_READ_PAGE,
      title: '用 Plip 阅读此网页',
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: MENU_PICK_ELEMENT,
      title: '用 Plip 点选正文区域阅读',
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: MENU_READ_SELECTION,
      title: '用 Plip 阅读选中内容',
      contexts: ['selection'],
    });
  } catch (error) {
    console.warn('[Plip Extension] Context menu setup skipped:', error);
  }
}

chrome.runtime.onInstalled.addListener(() => {
  void setupContextMenus();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === 'loading') {
    void chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
    return;
  }
  if (changeInfo.status === 'complete') {
    const navKey = `${PENDING_NAV_KEY_PREFIX}${tabId}`;
    void (async () => {
      try {
        const stored = await chrome.storage.session.get<Record<string, { createdAt?: number } | undefined>>(navKey);
        const pending = stored[navKey];
        if (!pending) return;
        await chrome.storage.session.remove(navKey);
        if (pending.createdAt && Date.now() - pending.createdAt > 20_000) return;
        // Best-effort reopen if Chrome preserved activeTab grant across same-origin navigation.
        const snapshot = await captureLiveSnapshot(tabId, false);
        const sessionKey = createSessionKey();
        await saveSession({
          key: sessionKey,
          tabId,
          snapshot,
          selectionOnly: false,
          createdAt: Date.now(),
        });
        await ensureOverlayScript(tabId);
        const readerUrl = chrome.runtime.getURL(
          `reader.html?session=${encodeURIComponent(sessionKey)}&mode=overlay`,
        );
        const paperBg = await resolveStoredPaperBg();
        await chrome.scripting.executeScript({
          target: { tabId },
          func: (url: string, key: string, bg: string) => {
            window.__plipExtOverlay?.open(url, key, bg);
          },
          args: [readerUrl, sessionKey, paperBg],
        });
      } catch {
        // activeTab grant is revoked across full page navigations by design; fall back quietly to the loaded page.
      }
    })();
  }
});

chrome.action.onClicked.addListener((tab) => {
  void openReaderOverlayForTab(tab, { toggleIfOpen: true });
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command !== 'toggle-reader') return;
  void (async () => {
    const targetTab = tab ?? (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    if (targetTab) {
      await openReaderOverlayForTab(targetTab, { toggleIfOpen: true });
    }
  })();
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (!tab) return;
  if (info.menuItemId === MENU_READ_PAGE) {
    void openReaderOverlayForTab(tab, { selectionOnly: false, toggleIfOpen: false });
  } else if (info.menuItemId === MENU_READ_SELECTION) {
    void openReaderOverlayForTab(tab, { selectionOnly: true, toggleIfOpen: false });
  } else if (info.menuItemId === MENU_PICK_ELEMENT) {
    void startElementPickerInTab(tab);
  }
});

chrome.runtime.onMessage.addListener((rawMessage, sender, sendResponse) => {
  const message = rawMessage as ExtensionMessage | null;
  if (!message || typeof message !== 'object' || typeof message.type !== 'string') {
    return false;
  }

  (async () => {
    try {
      switch (message.type) {
        case 'plip:get-session': {
          const session = await loadSession(message.sessionKey);
          if (!session) {
            sendResponse({ ok: false, error: '页面阅读会话已过期，请点击插件图标重新打开。' } satisfies ExtensionMessageResponse);
            return;
          }
          sendResponse({ ok: true, session } satisfies ExtensionMessageResponse);
          return;
        }

        case 'plip:overlay-ready': {
          if (typeof sender.tab?.id === 'number') {
            await markOverlayReadyInTab(sender.tab.id, message.sessionKey);
          }
          sendResponse({ ok: true } satisfies ExtensionMessageResponse);
          return;
        }

        case 'plip:refresh-session': {
          const existing = await loadSession(message.sessionKey);
          const targetTabId = sender.tab?.id ?? existing?.tabId;
          if (typeof targetTabId !== 'number') {
            sendResponse({ ok: false, error: '无法定位原网页标签页。' } satisfies ExtensionMessageResponse);
            return;
          }
          const snapshot = await captureLiveSnapshot(targetTabId, false);
          const updated: ExtensionReaderSession = {
            key: message.sessionKey,
            tabId: targetTabId,
            snapshot,
            selectionOnly: existing ? Boolean(existing.selectionOnly && snapshot.selectedHtml) : false,
            createdAt: Date.now(),
          };
          await saveSession(updated);
          sendResponse({ ok: true, session: updated } satisfies ExtensionMessageResponse);
          return;
        }

        case 'plip:close-overlay': {
          if (typeof sender.tab?.id === 'number') {
            await closeOverlayInTab(sender.tab.id);
          }
          sendResponse({ ok: true } satisfies ExtensionMessageResponse);
          return;
        }

        case 'plip:start-picker': {
          if (sender.tab) {
            await startElementPickerInTab(sender.tab);
          }
          sendResponse({ ok: true } satisfies ExtensionMessageResponse);
          return;
        }

        case 'plip:element-picked': {
          if (sender.tab) {
            await openReaderOverlayForTab(sender.tab, {
              selectionOnly: false,
              toggleIfOpen: false,
              preservePicked: true,
            });
          }
          sendResponse({ ok: true } satisfies ExtensionMessageResponse);
          return;
        }

        case 'plip:open-in-tab': {
          const existing = await loadSession(message.sessionKey);
          if (!existing) {
            sendResponse({ ok: false, error: '阅读内容已过期，请返回原网页重新打开。' } satisfies ExtensionMessageResponse);
            return;
          }
          const nextKey = createSessionKey();
          await saveSession({
            ...existing,
            key: nextKey,
            selectionOnly: typeof message.selectionOnly === 'boolean'
              ? Boolean(message.selectionOnly && existing.snapshot.selectedHtml)
              : existing.selectionOnly,
            createdAt: Date.now(),
          });
          const readerUrl = chrome.runtime.getURL(
            `reader.html?session=${encodeURIComponent(nextKey)}&mode=tab`,
          );
          const index = typeof sender.tab?.index === 'number' ? sender.tab.index + 1 : undefined;
          await chrome.tabs.create({ url: readerUrl, active: true, index });
          if (typeof sender.tab?.id === 'number') {
            await closeOverlayInTab(sender.tab.id);
          }
          sendResponse({ ok: true } satisfies ExtensionMessageResponse);
          return;
        }

        case 'plip:fallback-open-tab': {
          const readerUrl = chrome.runtime.getURL(
            `reader.html?session=${encodeURIComponent(message.sessionKey)}&mode=tab`,
          );
          const index = typeof sender.tab?.index === 'number' ? sender.tab.index + 1 : undefined;
          await chrome.tabs.create({ url: readerUrl, active: true, index });
          if (typeof sender.tab?.id === 'number') {
            await closeOverlayInTab(sender.tab.id);
          }
          sendResponse({ ok: true } satisfies ExtensionMessageResponse);
          return;
        }

        case 'plip:fetch-page-image': {
          const tabId = sender.tab?.id;
          if (typeof tabId !== 'number' || !/^https?:\/\//i.test(message.url)) {
            sendResponse({ ok: true, dataUrl: null } satisfies ExtensionMessageResponse);
            return;
          }
          try {
            await ensureOverlayScript(tabId);
            const [res] = await chrome.scripting.executeScript<[string], string | null>({
              target: { tabId },
              func: async (imageUrl: string) => {
                if (!window.__plipExtOverlay?.fetchImageAsDataUrl) return null;
                return window.__plipExtOverlay.fetchImageAsDataUrl(imageUrl);
              },
              args: [message.url],
            });
            sendResponse({ ok: true, dataUrl: res?.result ?? null } satisfies ExtensionMessageResponse);
          } catch {
            sendResponse({ ok: true, dataUrl: null } satisfies ExtensionMessageResponse);
          }
          return;
        }

        case 'plip:navigate-page': {
          const tabId = sender.tab?.id;
          if (!/^https?:\/\//i.test(message.url)) {
            sendResponse({ ok: false, error: '无效的链接地址' } satisfies ExtensionMessageResponse);
            return;
          }
          if (typeof tabId === 'number') {
            await chrome.storage.session.set({
              [`${PENDING_NAV_KEY_PREFIX}${tabId}`]: { createdAt: Date.now() },
            });
            await closeOverlayInTab(tabId);
            await chrome.tabs.update(tabId, { url: message.url });
          } else {
            await chrome.tabs.create({ url: message.url, active: true });
          }
          sendResponse({ ok: true } satisfies ExtensionMessageResponse);
          return;
        }

        default:
          sendResponse({ ok: false, error: 'Unknown message type' } satisfies ExtensionMessageResponse);
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      sendResponse({ ok: false, error: text } satisfies ExtensionMessageResponse);
    }
  })();

  return true;
});
