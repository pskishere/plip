import { sha256 } from '@noble/hashes/sha2.js';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Button } from '../../src/components/common/Button';
import { MotionPresence } from '../../src/components/common/MotionPresence';
import { setReaderImageErrorFallback } from '../../src/components/reader/BlockRenderer';
import { BookAssetRevisionContext } from '../../src/components/reader/BookAssetRevisionContext';
import { ReaderView, type ReaderInitialData } from '../../src/components/reader/ReaderView';
import { FloatingPlayerContext } from '../../src/components/audiobook/FloatingPlayerContext';
import { BuiltinPluginsContext, type BuiltinPluginsState } from '../../src/core/plugins/builtinPluginsContext';
import {
  Layers,
  RotateCcw,
  X,
} from '../../src/components/icons/IconfontIcons';
import { useLocale } from '../../src/lib/i18n';
import {
  getAnnotationsForBook,
  getBookmarksForBook,
  LOCAL_LIBRARY_MUTATION_EVENT,
} from '../../src/lib/storage/db';
import { buildReaderBookFromWebSnapshot } from '../../src/lib/web/webPageExtractor';
import type { WebCapturePagination, WebCaptureSnapshot } from '../../src/lib/web/webTypes';
import { NOTES_PLUGIN_ID } from '../../src/plugins/notes/register';
import {
  DEFAULT_READER_SETTINGS,
  resolveAccent,
  type AiSettings,
  type BookMeta,
  type BookMetaUpdate,
  type ChapterData,
  type ReaderDestination,
  type ReaderSettings,
} from '../../src/types/book';
import { articleChaptersToMarkdown, cleanWebArticleTitle } from './articleTools';
import {
  createEmptyExtensionAiSettings,
  ExtensionAiSettingsModal,
  type ExtensionSettingsTab,
} from './ExtensionAiSettingsModal';
import { ExtensionHistoryDrawer } from './ExtensionHistoryDrawer';
import { ExtensionTopBarMenu } from './ExtensionTopBarMenu';
import { ExtensionTtsMiniBar } from './ExtensionTtsMiniBar';
import { extText } from './extI18n';
import {
  AI_SETTINGS_STORAGE_KEY,
  HISTORY_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  type ExtensionDisplayMode,
  type ExtensionHistoryEntry,
  type ExtensionMessageResponse,
} from './protocol';
import { useBrowserTts } from './useBrowserTts';

const EXTENSION_BUILTIN_PLUGINS: BuiltinPluginsState = {
  prefs: { ai: false, notes: true },
  isPluginEnabled: (pluginId) => pluginId === NOTES_PLUGIN_ID,
};

const MAX_HISTORY_ENTRIES = 80;
const TRACKING_PARAM_PREFIXES = ['utm_', 'spm', 'fbclid', 'gclid', 'yclid', 'mc_cid', 'mc_eid', 'ref_src'];

function canonicalWebBookId(rawUrl?: string, canonicalUrl?: string): string {
  const candidate = (canonicalUrl || rawUrl || '').trim();
  let normalized = candidate;
  try {
    const parsed = new URL(candidate);
    parsed.hash = '';
    for (const key of [...parsed.searchParams.keys()]) {
      const lower = key.toLowerCase();
      if (TRACKING_PARAM_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(prefix))) {
        parsed.searchParams.delete(key);
      }
    }
    parsed.searchParams.sort();
    normalized = parsed.href.replace(/\/+$/, '');
  } catch {
    normalized = candidate || `page-${Date.now()}`;
  }
  const digest = sha256(new TextEncoder().encode(normalized));
  const hex = Array.from(digest.slice(0, 10), (b) => b.toString(16).padStart(2, '0')).join('');
  return `ext-web:${hex}`;
}

function extractDomain(rawUrl?: string): string {
  try {
    return new URL(rawUrl || '').hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

interface LoadedArticle {
  openSeq: number;
  book: BookMeta;
  chapters: ChapterData[];
  initialData: ReaderInitialData;
  initialDestination: ReaderDestination | null;
  extractorUsed: string;
  pagination?: WebCapturePagination;
  hasSelection: boolean;
  selectionOnly: boolean;
}

function defaultSettingsWithSystemScheme(): ReaderSettings {
  const prefersDark = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-color-scheme: dark)')?.matches;
  const appearance = prefersDark ? 'dark' : DEFAULT_READER_SETTINGS.appAppearance;
  return {
    ...DEFAULT_READER_SETTINGS,
    appAppearance: appearance,
    theme: appearance,
    readingMode: 'scroll',
  };
}

function normalizeStoredSettings(raw: unknown): ReaderSettings {
  const fallback = defaultSettingsWithSystemScheme();
  if (!raw || typeof raw !== 'object') return fallback;
  const saved = raw as Partial<ReaderSettings>;
  const theme =
    saved.theme === 'light' || saved.theme === 'sepia' || saved.theme === 'dark'
      ? saved.theme
      : saved.appAppearance === 'dark'
        ? 'dark'
        : fallback.theme;
  const appAppearance: 'light' | 'dark' =
    theme === 'dark' ? 'dark' : saved.appAppearance === 'dark' ? 'dark' : 'light';
  return {
    ...fallback,
    ...saved,
    appAppearance,
    theme,
  };
}

function normalizeStoredAiSettings(raw: unknown): AiSettings {
  const fallback = createEmptyExtensionAiSettings();
  if (!raw || typeof raw !== 'object') return fallback;
  return {
    ...fallback,
    ...(raw as Partial<AiSettings>),
  };
}

function normalizeStoredHistory(raw: unknown): ExtensionHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is ExtensionHistoryEntry =>
      Boolean(item && typeof item === 'object' && typeof (item as ExtensionHistoryEntry).bookId === 'string' && typeof (item as ExtensionHistoryEntry).url === 'string'),
    )
    .sort((a, b) => b.lastReadAt - a.lastReadAt)
    .slice(0, MAX_HISTORY_ENTRIES);
}

export function ExtensionReaderApp() {
  useLocale();
  const params = useMemo(() => new URLSearchParams(window.location.search), []);
  const sessionKey = params.get('session') ?? '';
  const displayMode: ExtensionDisplayMode = params.get('mode') === 'tab' ? 'tab' : 'overlay';

  const [settings, setSettings] = useState<ReaderSettings>(defaultSettingsWithSystemScheme);
  const [aiSettings, setAiSettings] = useState<AiSettings>(createEmptyExtensionAiSettings);
  const [history, setHistory] = useState<ExtensionHistoryEntry[]>([]);
  const [settingsDrawerTab, setSettingsDrawerTab] = useState<ExtensionSettingsTab | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [snapshot, setSnapshot] = useState<WebCaptureSnapshot | null>(null);
  const [selectionOnly, setSelectionOnly] = useState(false);
  const [article, setArticle] = useState<LoadedArticle | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const openSeqRef = useRef(0);
  const toastTimerRef = useRef<number | null>(null);
  const historyRef = useRef<ExtensionHistoryEntry[]>(history);
  historyRef.current = history;
  const articleRef = useRef<LoadedArticle | null>(article);
  articleRef.current = article;
  const progressWriteTimerRef = useRef<number | null>(null);

  const showToast = useCallback((message: string) => {
    setToast(message);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(() => {
      setToast(null);
      toastTimerRef.current = null;
    }, 2400);
  }, []);

  useEffect(() => () => {
    if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
    if (progressWriteTimerRef.current !== null) window.clearTimeout(progressWriteTimerRef.current);
  }, []);

  // Register authenticated host-page image fallback so private / anti-hotlink images render reliably.
  useEffect(() => {
    if (displayMode !== 'overlay') return;
    setReaderImageErrorFallback(async (url: string) => {
      try {
        const res = await chrome.runtime.sendMessage<ExtensionMessageResponse>({
          type: 'plip:fetch-page-image',
          url,
        });
        if (res && res.ok && typeof res.dataUrl === 'string' && res.dataUrl.startsWith('data:')) {
          return res.dataUrl;
        }
      } catch {
        // Ignore fallback failures.
      }
      return null;
    });
    return () => {
      setReaderImageErrorFallback(null);
    };
  }, [displayMode]);

  const persistHistory = useCallback((next: ExtensionHistoryEntry[]) => {
    const trimmed = next
      .sort((a, b) => b.lastReadAt - a.lastReadAt)
      .slice(0, MAX_HISTORY_ENTRIES);
    historyRef.current = trimmed;
    setHistory(trimmed);
    void chrome.storage.local.set({ [HISTORY_STORAGE_KEY]: trimmed }).catch(() => {});
  }, []);

  const upsertHistoryEntry = useCallback((entry: ExtensionHistoryEntry) => {
    const rest = historyRef.current.filter((item) => item.bookId !== entry.bookId);
    persistHistory([entry, ...rest]);
  }, [persistHistory]);

  // Load persisted reader typography/theme, AI settings, and reading history.
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const stored = await chrome.storage.local.get<Record<string, unknown>>([
          SETTINGS_STORAGE_KEY,
          AI_SETTINGS_STORAGE_KEY,
          HISTORY_STORAGE_KEY,
        ]);
        if (!active) return;
        if (stored[SETTINGS_STORAGE_KEY]) {
          setSettings(normalizeStoredSettings(stored[SETTINGS_STORAGE_KEY]));
        }
        if (stored[AI_SETTINGS_STORAGE_KEY]) {
          setAiSettings(normalizeStoredAiSettings(stored[AI_SETTINGS_STORAGE_KEY]));
        }
        if (stored[HISTORY_STORAGE_KEY]) {
          const normalized = normalizeStoredHistory(stored[HISTORY_STORAGE_KEY]);
          historyRef.current = normalized;
          setHistory(normalized);
        }
      } catch {
        // Fall back to defaults if storage is unavailable.
      }
    })();

    const onStorageChange = (changes: Record<string, chrome.storage.StorageChange>, areaName: string) => {
      if (areaName !== 'local') return;
      if (changes[SETTINGS_STORAGE_KEY]) {
        setSettings(normalizeStoredSettings(changes[SETTINGS_STORAGE_KEY].newValue));
      }
      if (changes[AI_SETTINGS_STORAGE_KEY]) {
        setAiSettings(normalizeStoredAiSettings(changes[AI_SETTINGS_STORAGE_KEY].newValue));
      }
      if (changes[HISTORY_STORAGE_KEY]) {
        const normalized = normalizeStoredHistory(changes[HISTORY_STORAGE_KEY].newValue);
        historyRef.current = normalized;
        setHistory(normalized);
      }
    };
    chrome.storage.onChanged.addListener(onStorageChange);
    return () => {
      active = false;
      chrome.storage.onChanged.removeListener(onStorageChange);
    };
  }, []);

  // Keep annotation counts in history in sync whenever highlights/thoughts are added or deleted.
  useEffect(() => {
    const onMutation = () => {
      const current = articleRef.current;
      if (!current || !current.book.id.startsWith('ext-web:')) return;
      const targetId = current.book.id;
      void getAnnotationsForBook(targetId)
        .then((notes) => {
          const existing = historyRef.current.find((item) => item.bookId === targetId);
          if (!existing || existing.annotationCount === notes.length) return;
          upsertHistoryEntry({ ...existing, annotationCount: notes.length });
        })
        .catch(() => {});
    };
    window.addEventListener(LOCAL_LIBRARY_MUTATION_EVENT, onMutation);
    return () => window.removeEventListener(LOCAL_LIBRARY_MUTATION_EVENT, onMutation);
  }, [upsertHistoryEntry]);

  const handleUpdateSettings = useCallback((patch: Partial<ReaderSettings>) => {
    setSettings((prev) => {
      const nextTheme = patch.theme ?? patch.appAppearance ?? prev.theme;
      const nextAppearance: 'light' | 'dark' =
        patch.appAppearance ?? (nextTheme === 'dark' ? 'dark' : 'light');
      const next: ReaderSettings = {
        ...prev,
        ...patch,
        appAppearance: nextAppearance,
        theme: nextTheme,
      };
      void chrome.storage.local.set({ [SETTINGS_STORAGE_KEY]: next }).catch(() => {});
      return next;
    });
  }, []);

  const handleSaveAiSettings = useCallback((next: AiSettings) => {
    const normalized = normalizeStoredAiSettings(next);
    setAiSettings(normalized);
    void chrome.storage.local.set({ [AI_SETTINGS_STORAGE_KEY]: normalized }).catch(() => {});
    const cleared = !normalized.baseUrl.trim() && !normalized.apiKey.trim() && !normalized.model.trim();
    showToast(cleared ? extText('已清除 AI 模型设置') : extText('已保存 AI 模型设置'));
  }, [showToast]);

  // Mirror full Plip V4 theme, shell palette, and accent CSS variables onto :root.
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.dataset.theme = settings.appAppearance;
    root.dataset.shellPalette = settings.shellPalette ?? DEFAULT_READER_SETTINGS.shellPalette;
    delete root.dataset.eink;
    const lightAccent = resolveAccent(settings.accent, 'light');
    const darkAccent = resolveAccent(settings.accent, 'dark');
    if (lightAccent && darkAccent) {
      root.style.setProperty('--plip-user-accent-light', lightAccent.accent);
      root.style.setProperty('--plip-user-accent-light-hover', lightAccent.hover);
      root.style.setProperty('--plip-user-accent-light-soft', lightAccent.soft);
      root.style.setProperty('--plip-user-accent-dark', darkAccent.accent);
      root.style.setProperty('--plip-user-accent-dark-hover', darkAccent.hover);
      root.style.setProperty('--plip-user-accent-dark-soft', darkAccent.soft);
    } else {
      root.style.removeProperty('--plip-user-accent-light');
      root.style.removeProperty('--plip-user-accent-light-hover');
      root.style.removeProperty('--plip-user-accent-light-soft');
      root.style.removeProperty('--plip-user-accent-dark');
      root.style.removeProperty('--plip-user-accent-dark-hover');
      root.style.removeProperty('--plip-user-accent-dark-soft');
    }
  }, [settings.accent, settings.appAppearance, settings.shellPalette]);

  const parseSnapshotIntoArticle = useCallback(async (
    nextSnapshot: WebCaptureSnapshot,
    useSelectionOnly: boolean,
    restoreSavedPosition = true,
  ): Promise<LoadedArticle> => {
    const stableBookId = useSelectionOnly
      ? undefined
      : canonicalWebBookId(nextSnapshot.url, nextSnapshot.canonicalUrl);
    const built = await buildReaderBookFromWebSnapshot(nextSnapshot, {
      selectionOnly: useSelectionOnly,
      bookId: stableBookId,
    });
    if (built.chapters.length === 0 || built.book.totalChars === 0) {
      throw new Error(extText('未能从当前网页识别到可阅读的正文内容'));
    }

    const cleanedTitle = cleanWebArticleTitle(built.book.title, built.book.publisher, built.book.sourceUrl);
    const [savedAnnotations, savedBookmarks, storedHistoryRaw] = await Promise.all([
      stableBookId ? getAnnotationsForBook(stableBookId).catch(() => []) : Promise.resolve([]),
      stableBookId ? getBookmarksForBook(stableBookId).catch(() => []) : Promise.resolve([]),
      stableBookId && restoreSavedPosition
        ? chrome.storage.local
            .get<Record<string, unknown>>(HISTORY_STORAGE_KEY)
            .then((res) => normalizeStoredHistory(res[HISTORY_STORAGE_KEY]))
            .catch(() => historyRef.current)
        : Promise.resolve(historyRef.current),
    ]);

    const savedRecord = stableBookId
      ? storedHistoryRaw.find((entry) => entry.bookId === stableBookId)
      : undefined;

    const maxChapter = Math.max(0, built.chapters.length - 1);
    const restoredChapter = savedRecord
      ? Math.max(0, Math.min(maxChapter, savedRecord.chapterIndex))
      : 0;
    const maxBlock = Math.max(0, (built.chapters[restoredChapter]?.blocks.length ?? 1) - 1);
    const restoredBlock = savedRecord
      ? Math.max(0, Math.min(maxBlock, savedRecord.blockIndex))
      : 0;
    const hasRestoredOffset = Boolean(
      restoreSavedPosition && savedRecord && (restoredChapter > 0 || restoredBlock > 2),
    );

    const book: BookMeta = {
      ...built.book,
      title: cleanedTitle,
      progress: hasRestoredOffset
        ? {
            chapterIndex: restoredChapter,
            blockIndex: restoredBlock,
            scrollRatio: savedRecord?.scrollRatio ?? 0,
            percent: 0,
          }
        : built.book.progress,
    };

    if (stableBookId && nextSnapshot.url) {
      upsertHistoryEntry({
        bookId: stableBookId,
        title: cleanedTitle,
        url: nextSnapshot.url,
        domain: extractDomain(nextSnapshot.url),
        author: book.author,
        chapterIndex: restoredChapter,
        blockIndex: restoredBlock,
        scrollRatio: savedRecord?.scrollRatio ?? 0,
        annotationCount: savedAnnotations.length,
        lastReadAt: Date.now(),
      });
    }

    openSeqRef.current += 1;
    const openSeq = openSeqRef.current;
    const initialData: ReaderInitialData = {
      chapters: built.chapters,
      chaptersFullyLoaded: true,
      annotations: savedAnnotations,
      bookmarks: savedBookmarks,
      chat: [],
    };
    document.title = `${cleanedTitle} — Plip`;
    return {
      openSeq,
      book,
      chapters: built.chapters,
      initialData,
      initialDestination: hasRestoredOffset
        ? { chapterIndex: restoredChapter, blockIndex: restoredBlock }
        : null,
      extractorUsed: built.extracted.extractorUsed,
      pagination: built.extracted.pagination ?? nextSnapshot.pagination,
      hasSelection: Boolean(nextSnapshot.selectedHtml),
      selectionOnly: Boolean(useSelectionOnly && nextSnapshot.selectedHtml),
    };
  }, [upsertHistoryEntry]);

  // Notify overlay host immediately so the CSP fallback timer is cancelled.
  useEffect(() => {
    if (displayMode !== 'overlay' || !sessionKey) return;
    void chrome.runtime.sendMessage({
      type: 'plip:overlay-ready',
      sessionKey,
    }).catch(() => {});
  }, [displayMode, sessionKey]);

  // Initial session load & extraction.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      if (!sessionKey) {
        setError(extText('缺少页面快照参数，请点击插件图标重新打开。'));
        setLoading(false);
        return;
      }
      setLoading(true);
      setError(null);
      try {
        const res = await chrome.runtime.sendMessage<ExtensionMessageResponse>({
          type: 'plip:get-session',
          sessionKey,
        });
        if (!res || !res.ok || !res.session) {
          throw new Error(res && !res.ok ? res.error : extText('无法读取当前网页内容'));
        }
        if (cancelled) return;
        const loadedSession = res.session;
        setSnapshot(loadedSession.snapshot);
        setSelectionOnly(loadedSession.selectionOnly);
        const parsed = await parseSnapshotIntoArticle(
          loadedSession.snapshot,
          loadedSession.selectionOnly,
          true,
        );
        if (cancelled) return;
        setArticle(parsed);
        if (parsed.initialDestination) {
          showToast(extText('已恢复上次阅读位置'));
        }
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : extText('解析当前网页失败'));
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [parseSnapshotIntoArticle, sessionKey, showToast]);

  const tts = useBrowserTts(
    article?.chapters ?? [],
    article?.book.language,
    () => showToast(extText('当前浏览器不支持系统朗读')),
  );

  const handleCloseReader = useCallback(() => {
    tts.stop();
    if (displayMode === 'overlay') {
      void chrome.runtime.sendMessage({ type: 'plip:close-overlay' }).catch(() => {});
    } else {
      window.close();
    }
  }, [displayMode, tts]);

  // Allow Escape to close the overlay while loading or showing an error screen.
  useEffect(() => {
    if (!loading && !error && article) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        handleCloseReader();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [article, error, handleCloseReader, loading]);

  const handleRefreshCapture = useCallback(async () => {
    if (refreshing || !sessionKey) return;
    setRefreshing(true);
    try {
      const res = await chrome.runtime.sendMessage<ExtensionMessageResponse>({
        type: 'plip:refresh-session',
        sessionKey,
      });
      if (!res || !res.ok || !res.session) {
        throw new Error(res && !res.ok ? res.error : extText('重新提取失败'));
      }
      const nextSnapshot = res.session.snapshot;
      const nextSelectionOnly = Boolean(selectionOnly && nextSnapshot.selectedHtml);
      setSnapshot(nextSnapshot);
      setSelectionOnly(nextSelectionOnly);
      const parsed = await parseSnapshotIntoArticle(nextSnapshot, nextSelectionOnly, false);
      setArticle(parsed);
      setError(null);
      showToast(extText('已重新提取当前网页'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : extText('重新提取失败'));
    } finally {
      setRefreshing(false);
    }
  }, [parseSnapshotIntoArticle, refreshing, selectionOnly, sessionKey, showToast]);

  const handleStartElementPicker = useCallback(() => {
    if (displayMode !== 'overlay') return;
    tts.stop();
    void chrome.runtime.sendMessage({
      type: 'plip:start-picker',
      sessionKey,
    }).catch(() => {});
  }, [displayMode, sessionKey, tts]);

  const handleToggleSelectionMode = useCallback(async () => {
    if (!snapshot || !snapshot.selectedHtml) return;
    const next = !selectionOnly;
    try {
      const parsed = await parseSnapshotIntoArticle(snapshot, next, false);
      setSelectionOnly(next);
      setArticle(parsed);
      showToast(next ? extText('已切换为仅看选中内容') : extText('已切换为完整正文'));
    } catch (err) {
      showToast(err instanceof Error ? err.message : extText('切换内容失败'));
    }
  }, [parseSnapshotIntoArticle, selectionOnly, showToast, snapshot]);

  const handleCopyMarkdown = useCallback(() => {
    const current = articleRef.current;
    if (!current) return;
    const markdown = articleChaptersToMarkdown(current.book, current.chapters);
    void navigator.clipboard
      .writeText(markdown)
      .then(() => showToast(extText('已复制全文 Markdown')))
      .catch(() => showToast(extText('复制失败，请检查剪贴板权限')));
  }, [showToast]);

  const handleOpenInTab = useCallback(() => {
    if (!sessionKey) return;
    tts.stop();
    void chrome.runtime.sendMessage({
      type: 'plip:open-in-tab',
      sessionKey,
      selectionOnly,
    }).catch(() => {});
  }, [selectionOnly, sessionKey, tts]);

  const handleNavigatePage = useCallback((url: string) => {
    tts.stop();
    void chrome.runtime.sendMessage({
      type: 'plip:navigate-page',
      url,
    }).catch(() => {});
  }, [tts]);

  const handleStartListening = useCallback(
    (chapterIndex: number, blockIndex: number, _language?: unknown, textOffset?: number) => {
      tts.start(chapterIndex, blockIndex, textOffset);
    },
    [tts],
  );

  const handleUpdateBook = useCallback((_bookId: string, update: BookMetaUpdate) => {
    setArticle((prev) => {
      if (!prev) return prev;
      const { coverDataUrl, progress, readingSecondsDelta, minimumProgressPercent, ...rest } = update;
      const nextBook: BookMeta = { ...prev.book, ...rest };
      if (coverDataUrl === null) delete nextBook.coverDataUrl;
      else if (coverDataUrl !== undefined) nextBook.coverDataUrl = coverDataUrl;
      if (progress || minimumProgressPercent !== undefined) {
        const { pageIndex, ...position } = progress ?? {};
        nextBook.progress = { ...prev.book.progress, ...position };
        if (pageIndex === null) delete nextBook.progress.pageIndex;
        else if (pageIndex !== undefined) nextBook.progress.pageIndex = pageIndex;
        if (minimumProgressPercent !== undefined) {
          nextBook.progress.percent = Math.max(nextBook.progress.percent ?? 0, minimumProgressPercent);
        }
        // Debounce writing updated scroll/block position into per-URL reading history.
        if (nextBook.id.startsWith('ext-web:')) {
          const targetId = nextBook.id;
          const nextChapter = nextBook.progress.chapterIndex;
          const nextBlock = nextBook.progress.blockIndex;
          const nextRatio = nextBook.progress.scrollRatio;
          if (progressWriteTimerRef.current !== null) {
            window.clearTimeout(progressWriteTimerRef.current);
          }
          progressWriteTimerRef.current = window.setTimeout(() => {
            progressWriteTimerRef.current = null;
            const existing = historyRef.current.find((item) => item.bookId === targetId);
            if (!existing) return;
            upsertHistoryEntry({
              ...existing,
              chapterIndex: nextChapter,
              blockIndex: nextBlock,
              scrollRatio: nextRatio,
              lastReadAt: Date.now(),
            });
          }, 900);
        }
      }
      if (readingSecondsDelta) {
        nextBook.readingSeconds = (prev.book.readingSeconds ?? 0) + readingSecondsDelta;
      }
      return {
        ...prev,
        book: nextBook,
      };
    });
  }, [upsertHistoryEntry]);

  const handleRemoveHistoryEntry = useCallback((bookId: string) => {
    persistHistory(historyRef.current.filter((item) => item.bookId !== bookId));
  }, [persistHistory]);

  const handleClearHistory = useCallback(() => {
    persistHistory([]);
    showToast(extText('已清空阅读历史'));
  }, [persistHistory, showToast]);

  const noop = useCallback(() => {}, []);
  const handleOpenAiSettings = useCallback(() => setSettingsDrawerTab('ai'), []);
  const handleOpenPreferences = useCallback(() => setSettingsDrawerTab('preferences'), []);
  const handleOpenHistory = useCallback(() => setHistoryOpen(true), []);

  const effectivePaper = settings.theme;
  const readerSettings = settings;

  const extraHeaderActions = useMemo(() => (
    <ExtensionTopBarMenu
      displayMode={displayMode}
      hasSelection={Boolean(article?.hasSelection)}
      selectionOnly={selectionOnly}
      refreshing={refreshing}
      pagination={article?.pagination}
      historyCount={history.length}
      onToggleSelectionMode={() => void handleToggleSelectionMode()}
      onStartPicker={handleStartElementPicker}
      onRefresh={() => void handleRefreshCapture()}
      onCopyMarkdown={handleCopyMarkdown}
      onOpenInTab={handleOpenInTab}
      onNavigatePage={handleNavigatePage}
      onOpenHistory={handleOpenHistory}
      onOpenPreferences={handleOpenPreferences}
      onOpenAiSettings={handleOpenAiSettings}
    />
  ), [
    article?.hasSelection,
    article?.pagination,
    displayMode,
    handleCopyMarkdown,
    handleNavigatePage,
    handleOpenAiSettings,
    handleOpenHistory,
    handleOpenInTab,
    handleOpenPreferences,
    handleRefreshCapture,
    handleStartElementPicker,
    handleToggleSelectionMode,
    history.length,
    refreshing,
    selectionOnly,
  ]);

  const floatingTtsPlayer = useMemo(
    () => (tts.status !== 'idle' && article ? <ExtensionTtsMiniBar title={article.book.title} tts={tts} /> : null),
    [article, tts],
  );

  return (
    <BuiltinPluginsContext.Provider value={EXTENSION_BUILTIN_PLUGINS}>
      <div
        data-paper={effectivePaper}
        data-paper-texture={settings.paperTexture !== false ? 'on' : 'off'}
        data-dark-paper={effectivePaper === 'dark' ? (settings.darkPaperBg ?? 'carbon') : undefined}
        className="plip-page-stage relative flex h-screen w-screen flex-col overflow-hidden bg-[var(--plip-paper)] text-[var(--plip-ink)]"
      >
        {loading ? (
          <div className="mx-auto flex w-full max-w-[68ch] flex-1 flex-col justify-center gap-5 px-6 py-16">
            <div className="space-y-3">
              <div className="plip-ext-skeleton-bar h-7 w-3/4 rounded-[8px]" />
              <div className="plip-ext-skeleton-bar h-3.5 w-1/3 rounded-[6px]" />
            </div>
            <div className="space-y-2.5 pt-4">
              <div className="plip-ext-skeleton-bar h-4 w-full rounded-[6px]" />
              <div className="plip-ext-skeleton-bar h-4 w-[94%] rounded-[6px]" />
              <div className="plip-ext-skeleton-bar h-4 w-[88%] rounded-[6px]" />
              <div className="plip-ext-skeleton-bar h-4 w-[76%] rounded-[6px]" />
            </div>
            <div className="space-y-2.5 pt-2">
              <div className="plip-ext-skeleton-bar h-4 w-[96%] rounded-[6px]" />
              <div className="plip-ext-skeleton-bar h-4 w-[91%] rounded-[6px]" />
              <div className="plip-ext-skeleton-bar h-4 w-[62%] rounded-[6px]" />
            </div>
          </div>
        ) : error || !article ? (
          <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
            <div className="plip-eink-card flex w-full max-w-sm flex-col items-center gap-4 rounded-2xl bg-[var(--plip-surface)] px-6 py-7 shadow-[var(--plip-elev-card)]">
              <div className="space-y-1.5">
                <h1 className="text-[15px] font-semibold tracking-tight text-[var(--plip-ink)]">
                  {extText('无法渲染此网页')}
                </h1>
                <p className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                  {error || extText('未能识别到可阅读的正文内容。')}
                </p>
              </div>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                {displayMode === 'overlay' && (
                  <>
                    <Button variant="primary" size="md" onClick={handleStartElementPicker} className="gap-1.5">
                      <Layers className="size-3.5" aria-hidden="true" />
                      <span>{extText('点选区域')}</span>
                    </Button>
                    <Button variant="secondary" size="md" onClick={() => void handleRefreshCapture()} className="gap-1.5">
                      <RotateCcw className="size-3.5" aria-hidden="true" />
                      <span>{extText('重试提取')}</span>
                    </Button>
                  </>
                )}
                <Button variant="ghost" size="md" onClick={handleCloseReader} className="gap-1.5">
                  <X className="size-3.5" aria-hidden="true" />
                  <span>{displayMode === 'overlay' ? extText('返回原网页') : extText('关闭')}</span>
                </Button>
              </div>
            </div>
          </div>
        ) : (
          <FloatingPlayerContext.Provider value={floatingTtsPlayer}>
            <BookAssetRevisionContext.Provider value={0}>
              <ReaderView
                key={`${article.book.id}:${article.openSeq}`}
                book={article.book}
                destination={article.initialDestination}
                initialData={article.initialData}
                settings={readerSettings}
                aiSettings={aiSettings}
                onOpenAiSettings={handleOpenAiSettings}
                audioChapterIndex={tts.chapterIndex}
                audioActiveBlockIndex={tts.blockIndex}
                audioSentenceText={tts.sentenceText}
                audioSentenceStartOffset={null}
                audioTranslationLanguage={null}
                isAudioPlayingForThisBook={tts.status === 'playing'}
                isAudioPausedForThisBook={tts.status === 'paused'}
                hasMiniPlayer={tts.status !== 'idle'}
                onBack={handleCloseReader}
                onStartListening={handleStartListening}
                onToggleAudioPlay={tts.togglePlay}
                onUpdateBook={handleUpdateBook}
                onReadingActivity={noop}
                onUpdateSettings={handleUpdateSettings}
                backLabel={displayMode === 'overlay' ? extText('返回原网页') : extText('关闭阅读页')}
                backDesktopLabel={displayMode === 'overlay' ? extText('原网页') : extText('关闭')}
                extraHeaderActions={extraHeaderActions}
                autoStartTranslation={false}
                hideWebUrlBar
                hideProgress
                showPaperThemePicker
                onToast={showToast}
              />
            </BookAssetRevisionContext.Provider>
          </FloatingPlayerContext.Provider>
        )}

        <MotionPresence>
          {historyOpen ? (
            <ExtensionHistoryDrawer
              key="ext-history"
              entries={history}
              currentBookId={article?.book.id}
              onRemoveEntry={handleRemoveHistoryEntry}
              onClearAll={handleClearHistory}
              onToast={showToast}
              onClose={() => setHistoryOpen(false)}
            />
          ) : null}
        </MotionPresence>

        <MotionPresence>
          {settingsDrawerTab ? (
            <ExtensionAiSettingsModal
              key={`ext-settings-${settingsDrawerTab}`}
              initialTab={settingsDrawerTab}
              settings={settings}
              aiSettings={aiSettings}
              onUpdateSettings={handleUpdateSettings}
              onSaveAi={handleSaveAiSettings}
              onClose={() => setSettingsDrawerTab(null)}
            />
          ) : null}
        </MotionPresence>

        {toast && (
          <div
            role="status"
            aria-live="polite"
            className="plip-eink-card pointer-events-none fixed bottom-6 left-1/2 z-[var(--plip-z-toast)] -translate-x-1/2 rounded-full bg-[var(--plip-popover-bg)] px-4 py-2 text-xs font-medium text-[var(--plip-popover-text)] shadow-[var(--plip-popover-shadow)]"
          >
            {toast}
          </div>
        )}
      </div>
    </BuiltinPluginsContext.Provider>
  );
}
