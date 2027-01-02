import {
  ArrowDown,
  ArrowUpRight,
  Badge,
  BookOpen,
  BookmarkPlus,
  Bot,
  Check,
  ChevronDown,
  CircleAlert,
  Database,
  FileText,
  Globe,
  Headphones,
  ImagePlus,
  isIosDevice,
  isTauriApp,
  Layers,
  Maximize2,
  Minimize2,
  Pencil,
  Plus,
  PopoverPresence,
  saveAnnotation,
  Search,
  Send,
  Sparkles,
  Square,
  SquareTerminal,
  uid,
  useBuiltinPlugins,
  useLocale,
  X,
} from '../../../core/plugins/hostSdk';
import {
  deriveConversationTitle,
  fileToJpegDataUrl,
  loadAgentConversations,
  missingChatField,
  saveAgentConversations,
  type AgentBookImportHandler,
  type AgentConversationRecord,
  type AgentWebArticleImportHandler,
} from '../../../core/plugins/hostAiSdk';
import { createSteeringChannel, type HarnessEvent, type SteeringChannel } from '../harness/types';
import {
  AgentCheckpointStore,
  CHECKPOINT_POLICY_VERSION,
  createLocalStorageCheckpointAdapter,
  type AgentCheckpointRecord,
} from '../harness/checkpoint';
import {
  AgentApprovalCard,
  AgentCheckpointResumeBanner,
  CHECKPOINT_RESUME_MAX_AGE_MS,
  buildConversationRunId,
  buildResumePromptFromCheckpoint,
  clearConversationCheckpoints,
  createPendingApprovalController,
  findRecoverableCheckpointForConversation,
  type PendingApprovalEntry,
} from './AgentApprovalCard';
import { AgentAskUserCard } from './AgentAskUserCard';
import { ApprovalGrantStore } from '../harness/approvalGrants';
import {
  createPendingAskUserBridge,
  type PendingAskUserEntry,
} from '../harness/askUser';
import { translate } from '../i18n';
import { createPortal } from 'react-dom';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentMessage,
  AgentToolStep,
  AiSettings,
  Annotation,
  BookMeta,
  DailyReadingStats,
  RagIndexStats,
  RagSearchResult,
  ReaderSettings,
} from '../../../types/book';
import type { AudioCommandResult, SleepTimerOption } from '../../../hooks/useAudiobook';
import {
  getRagIndexStats,
  resolveCitationSource,
} from '../ragService';
import { AgentConversationMessage, type AgentMessageActions } from './AgentConversationMessage';
import { AgentExecutionTimeline } from './AgentExecutionTimeline';
import { AgentMessageMarkdown } from './AgentMessageMarkdown';
import {
  createEmptyTab,
  EMPTY_MESSAGES,
  formatShortBookTitle,
  RESIZE_EDGES,
  TAB_LIMIT,
  type OpenTab,
} from './agentTabModel';
import { AgentHistoryDrawer } from './AgentHistoryDrawer';
import { AgentHeaderStrip } from './AgentHeaderStrip';
import {
  resolveThreadEffectAction,
  resolveThreadScrollFollowOnScroll,
  type ThreadContentSnapshot,
} from './agentScrollFollow';
import { useAgentWindowGeometry } from './useAgentWindowGeometry';

export interface ActivePageContext {
  area: 'shelf' | 'notes' | 'profile' | 'reader';
  label: string;
  book?: BookMeta | null;
  chapterIndex?: number;
  chapterTitle?: string;
}

export interface AgentLaunchPayload {
  seq: number;
  prompt?: string;
  quote?: string;
  imageDataUrl?: string;
  bookId?: string;
  autoSend?: boolean;
}

interface PlipAgentDrawerProps {
  open: boolean;
  embeddedHost: HTMLElement | null;
  onClose: () => void;
  pageContext: ActivePageContext;
  launchPayload?: AgentLaunchPayload | null;
  onConsumeLaunch?: (seq: number) => void;
  books: BookMeta[];
  annotations: Annotation[];
  dailyStats: DailyReadingStats[] | null;
  readerSettings: ReaderSettings;
  aiSettings: AiSettings;
  onOpenAiSettings: (panel?: 'chat' | 'knowledge') => void;
  onUpdateReaderSettings: (patch: Partial<ReaderSettings>) => void;
  onOpenBook: (book: BookMeta, chapterIndex?: number, blockIndex?: number, textOffset?: number) => Promise<boolean>;
  onOpenWebUrl?: (url: string) => Promise<boolean>;
  onStartListening: (book: BookMeta, chapterIndex?: number) => Promise<AudioCommandResult>;
  onToggleAudioPlay: () => Promise<AudioCommandResult>;
  onSetAudioRate: (rate: number) => void;
  onSetEdgeVoice: (voiceId: string) => void;
  onSetAudioEngine?: (engine: 'edge' | 'local') => void;
  onSetLocalVoice?: (voiceId: string, lang?: 'zh' | 'en' | 'ja' | 'ko') => void;
  onSetSleepTimer: (minutes: SleepTimerOption) => void;
  onImportBook?: AgentBookImportHandler;
  onImportWebArticle?: AgentWebArticleImportHandler;
  onAnnotationsMutated: () => Promise<void>;
  onToast: (msg: string) => void;
}

const WEB_SEARCH_PREF_KEY = 'plip.agent.webSearchEnabled';

function readWebSearchPref(defaultEnabled: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(WEB_SEARCH_PREF_KEY);
    if (raw === '0' || raw === 'false') return false;
    if (raw === '1' || raw === 'true') return true;
  } catch {
    // ignore storage access errors
  }
  return defaultEnabled;
}


export const PlipAgentDrawer = React.memo(function PlipAgentDrawer({
  open,
  embeddedHost,
  onClose,
  pageContext,
  launchPayload,
  onConsumeLaunch,
  books,
  annotations,
  dailyStats,
  readerSettings,
  aiSettings,
  onOpenAiSettings,
  onUpdateReaderSettings,
  onOpenBook,
  onOpenWebUrl,
  onStartListening,
  onToggleAudioPlay,
  onSetAudioRate,
  onSetEdgeVoice,
  onSetAudioEngine,
  onSetLocalVoice,
  onSetSleepTimer,
  onImportBook,
  onImportWebArticle,
  onAnnotationsMutated,
  onToast,
}: PlipAgentDrawerProps) {
  const { prefs: builtinPluginPrefs, isPluginEnabled } = useBuiltinPlugins();
  const notesEnabled = builtinPluginPrefs.notes;
  const inTauri = isTauriApp();
  const locale = useLocale();
  const visibleBooks = useMemo(() => books.filter((b) => !b.isPrivate), [books]);
  const bookMap = useMemo(() => new Map(books.map((b) => [b.id, b])), [books]);
  // Stabilized lookup map whose reference only changes when book IDs, titles, or privacy flags change,
  // preventing reading-progress updates from invalidating React.memo across every transcript message.
  const stableBookLookupRef = useRef<{ signature: string; map: Map<string, BookMeta> }>({
    signature: '',
    map: new Map(),
  });
  const stableBookMap = useMemo(() => {
    let signature = '';
    for (let i = 0; i < books.length; i += 1) {
      const b = books[i];
      signature += `${b.id}\u0000${b.title}\u0000${b.isPrivate ? '1' : '0'}\u0001`;
    }
    if (signature === stableBookLookupRef.current.signature) {
      return stableBookLookupRef.current.map;
    }
    const nextMap = new Map(books.map((b) => [b.id, b]));
    stableBookLookupRef.current = { signature, map: nextMap };
    return nextMap;
  }, [books]);
  const chatReady = !missingChatField(aiSettings);

  const embedded = Boolean(embeddedHost);
  const windowRef = useRef<HTMLElement>(null);
  const pointerCleanupRef = useRef<(() => void) | null>(null);
  const {
    expanded,
    compactWindow,
    showMessageAvatars,
    shortWindow,
    computedStyle,
    startDrag,
    startResize,
    handleToggleExpand,
  } = useAgentWindowGeometry({
    open,
    embedded,
    inTauri,
    windowRef,
    pointerCleanupRef,
  });

  // Multi-tab conversations state (matching UniApp-personal conversation-tabs.ts)
  const [conversations, setConversations] = useState<AgentConversationRecord[]>([]);
  const [tabs, setTabs] = useState<OpenTab[]>(() => [createEmptyTab()]);
  const [activeTabKey, setActiveTabKey] = useState<string>(() => tabs[0].key);
  const [scopeBookId, setScopeBookId] = useState<string | 'all' | 'none'>('none');
  const [webSearchEnabled, setWebSearchEnabled] = useState<boolean>(() =>
    readWebSearchPref(aiSettings.webSearchEnabled !== false)
  );
  const isPrivateContext = useMemo(
    () => Boolean(
      pageContext.book?.isPrivate
      || (scopeBookId !== 'all' && scopeBookId !== 'none' && stableBookMap.get(scopeBookId)?.isPrivate)
    ),
    [pageContext.book?.isPrivate, scopeBookId, stableBookMap]
  );
  const effectiveWebSearch = !isPrivateContext && webSearchEnabled;
  const toggleWebSearch = useCallback(() => {
    setWebSearchEnabled((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(WEB_SEARCH_PREF_KEY, next ? '1' : '0');
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);
  const [attachedQuote, setAttachedQuote] = useState<string | null>(null);
  const [attachedImage, setAttachedImage] = useState<string | null>(null);
  const imageInputRef = useRef<HTMLInputElement>(null);

  // History drawer toggle
  const [historyOpen, setHistoryOpen] = useState(false);

  const showChat = useCallback(() => {
    setHistoryOpen(false);
    setConfirmDeleteId(null);
  }, []);

  const showHistory = useCallback(() => {
    setHistoryOpen(true);
  }, []);
  const [contextOpen, setContextOpen] = useState(false);
  const [scopeQuery, setScopeQuery] = useState('');
  const scopeMatches = useMemo(() => {
    const query = scopeQuery.trim().toLocaleLowerCase();
    if (!query) return [];
    return visibleBooks.filter((book) => {
      const haystack = `${book.title}\n${book.author}`.toLocaleLowerCase();
      return haystack.includes(query);
    }).slice(0, 8);
  }, [scopeQuery, visibleBooks]);
  const [composeExpanded, setComposeExpanded] = useState(false);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [mobileToolsOpen, setMobileToolsOpen] = useState(false);
  const mobileToolsMenuRef = useRef<HTMLDivElement>(null);
  const mobileToolsTriggerRef = useRef<HTMLButtonElement>(null);
  const commandMenuRef = useRef<HTMLDivElement>(null);
  const commandTriggerRef = useRef<HTMLButtonElement>(null);
  const contextPickerRef = useRef<HTMLDivElement>(null);
  const contextTriggerRef = useRef<HTMLButtonElement>(null);
  const [commandIndex, setCommandIndex] = useState(0);
  const [dismissedSlash, setDismissedSlash] = useState<string | null>(null);
  const [sendMode, setSendMode] = useState<'steer' | 'queue'>('steer');
  const [historyQuery, setHistoryQuery] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [errorBanner, setErrorBanner] = useState('');
  const [followLatest, setFollowLatest] = useState(true);
  const followLatestRef = useRef(true);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);

  const [ragStats, setRagStats] = useState<RagIndexStats | null>(null);
  const ragStatsFetchedBookCountRef = useRef<number>(-1);
  const [checkpointRev, setCheckpointRev] = useState(0);
  const bumpCheckpointRev = useCallback(() => setCheckpointRev((v) => v + 1), []);

  const checkpointStore = useMemo(
    () => new AgentCheckpointStore(createLocalStorageCheckpointAdapter()),
    []
  );

  const grantStore = useMemo(() => new ApprovalGrantStore(), []);
  const [pendingApprovals, setPendingApprovals] = useState<PendingApprovalEntry[]>([]);
  const approvalController = useMemo(
    () =>
      createPendingApprovalController({
        onChange: (snap) => setPendingApprovals([...snap]),
      }),
    []
  );
  const [pendingAskUsers, setPendingAskUsers] = useState<PendingAskUserEntry[]>([]);
  const askUserBridge = useMemo(
    () =>
      createPendingAskUserBridge({
        onChange: (snap) => setPendingAskUsers([...snap]),
      }),
    []
  );

  useEffect(() => {
    checkpointStore.prune(30, CHECKPOINT_RESUME_MAX_AGE_MS);
    bumpCheckpointRev();
  }, [checkpointStore, bumpCheckpointRev]);

  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const steeringChannelsRef = useRef<Map<string, SteeringChannel>>(new Map());
  const headerWrapRef = useRef<HTMLDivElement>(null);
  const scrollViewportRef = useRef<HTMLDivElement>(null);
  const scrollWrapRef = useRef<HTMLDivElement>(null);
  const lastChatStateRef = useRef<ThreadContentSnapshot | null>(null);
  const lastScrollTopRef = useRef(0);
  const lastScrollHeightRef = useRef(0);
  const lastUserScrollInputAtRef = useRef(0);
  const forceScrollPendingRef = useRef(false);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const composerResizeRef = useRef<{
    el: HTMLTextAreaElement | null;
    draft: string;
    expanded: boolean;
    tabKey: string;
    height: number | null;
    overflow: 'auto' | 'hidden' | '';
  }>({
    el: null,
    draft: '',
    expanded: false,
    tabKey: '',
    height: null,
    overflow: '',
  });
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const activeTabKeyRef = useRef(activeTabKey);
  activeTabKeyRef.current = activeTabKey;
  const consumedLaunchSeqRef = useRef<number>(-1);

  useEffect(() => () => {
    pointerCleanupRef.current?.();
    pointerCleanupRef.current = null;
    for (const controller of abortControllersRef.current.values()) {
      controller.abort();
    }
    abortControllersRef.current.clear();
    steeringChannelsRef.current.clear();
    approvalController.dispose();
    askUserBridge.dispose();
  }, [approvalController, askUserBridge]);

  const activeTab = useMemo(
    () => tabs.find((t) => t.key === activeTabKey) ?? tabs[0],
    [tabs, activeTabKey]
  );
  const activeTabRunningRef = useRef(activeTab.running);
  activeTabRunningRef.current = activeTab.running;

  const activeConversation = useMemo(
    () =>
      activeTab.conversationId
        ? conversations.find((c) => c.id === activeTab.conversationId) ?? null
        : null,
    [activeTab.conversationId, conversations]
  );

  const messages = activeConversation?.messages ?? EMPTY_MESSAGES;
  const conversationId = activeConversation?.id ?? null;
  const newestMessageId = messages.at(-1)?.id;

  const activeRecoverableCheckpoint = useMemo(() => {
    void checkpointRev;
    if (isPrivateContext || activeTab.running || !conversationId) return null;
    return findRecoverableCheckpointForConversation(checkpointStore, conversationId, {
      isPrivateBook: (bookId) => Boolean(stableBookMap.get(bookId)?.isPrivate),
    });
  }, [isPrivateContext, activeTab.running, conversationId, checkpointStore, stableBookMap, checkpointRev]);

  const activeTabApprovals = useMemo(
    () => pendingApprovals.filter((entry) => entry.tabId === activeTab.key),
    [pendingApprovals, activeTab.key]
  );
  const activePendingApproval = activeTabApprovals[0] ?? null;
  const activeApprovalQueueCount = activeTabApprovals.length;

  const activeTabAskUsers = useMemo(
    () => pendingAskUsers.filter((entry) => entry.tabId === activeTab.key),
    [pendingAskUsers, activeTab.key]
  );
  const activePendingAskUser = activeTabAskUsers[0] ?? null;
  const activeAskUserQueueCount = activeTabAskUsers.length;

  // Restore persisted conversations when the drawer mounts or after cloud sync.
  useEffect(() => {
    let active = true;
    const loadConversations = () => {
      void loadAgentConversations().then((loaded) => {
        if (!active) return;
        setConversations(loaded);
        if (loaded.length > 0) {
          setTabs((prev) => {
            if (prev.length === 1 && !prev[0].conversationId && !prev[0].draft) {
              return [{ ...prev[0], conversationId: loaded[0].id }];
            }
            return prev;
          });
        }
      });
    };
    loadConversations();
    window.addEventListener('plip:library-synced', loadConversations);
    return () => {
      active = false;
      window.removeEventListener('plip:library-synced', loadConversations);
    };
  }, []);

  const needsRagStats = open && messages.length === 0 && !activeTab.running;
  useEffect(() => {
    if (!needsRagStats) return;
    if (ragStatsFetchedBookCountRef.current === books.length) return;
    let active = true;
    let idleId: number | null = null;
    let timerId: number | null = null;
    const fetchStats = () => {
      getRagIndexStats()
        .then((stats) => {
          if (!active) return;
          ragStatsFetchedBookCountRef.current = books.length;
          setRagStats((prev) => (prev && prev.totalChunks === stats.totalChunks ? prev : stats));
        })
        .catch(() => {});
    };
    const ric = (window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    }).requestIdleCallback;
    if (typeof ric === 'function') {
      idleId = ric(fetchStats, { timeout: 600 });
    } else {
      timerId = window.setTimeout(fetchStats, 120);
    }
    return () => {
      active = false;
      if (idleId !== null) {
        (window as Window & { cancelIdleCallback?: (id: number) => void }).cancelIdleCallback?.(idleId);
      }
      if (timerId !== null) {
        window.clearTimeout(timerId);
      }
    };
  }, [needsRagStats, books.length]);

  const readerBookId = pageContext.area === 'reader' ? pageContext.book?.id : undefined;
  useEffect(() => {
    setScopeBookId(readerBookId ?? 'none');
  }, [readerBookId]);

  const armFollowLatest = useCallback(() => {
    followLatestRef.current = true;
    setFollowLatest(true);
    setHasUnreadBelow(false);
  }, []);

  const syncChatScrolled = useCallback((scrolled: boolean) => {
    const nextViewport = scrolled ? 'true' : 'false';
    const viewport = scrollViewportRef.current;
    if (viewport && viewport.dataset.scrolled !== nextViewport) {
      viewport.dataset.scrolled = nextViewport;
    }
    const header = headerWrapRef.current;
    if (header) {
      const nextHeader = embedded && scrolled ? 'true' : 'false';
      if (header.dataset.scrolled !== nextHeader) {
        header.dataset.scrolled = nextHeader;
      }
    }
  }, [embedded]);

  const scrollRafRef = useRef<number | null>(null);
  const followScrollRafRef = useRef<number | null>(null);
  const threadContentRef = useRef<HTMLDivElement>(null);
  const isProgrammaticScrollRef = useRef(false);
  const programmaticScrollTargetRef = useRef<number | null>(null);
  const programmaticScrollUntilRef = useRef(0);
  const clearProgrammaticScrollGuard = useCallback(() => {
    programmaticScrollTargetRef.current = null;
    programmaticScrollUntilRef.current = 0;
  }, []);
  const scrollToBottom = useCallback((force = false) => {
    if (force) {
      armFollowLatest();
      forceScrollPendingRef.current = true;
    }
    if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const forced = force || forceScrollPendingRef.current;
      forceScrollPendingRef.current = false;
      const el = scrollWrapRef.current;
      if (!el) return;
      if (forced || followLatestRef.current) {
        const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
        const prevTop = el.scrollTop;
        if (Math.abs(targetTop - prevTop) > 1) {
          isProgrammaticScrollRef.current = true;
          el.scrollTop = el.scrollHeight;
          const appliedTop = el.scrollTop;
          isProgrammaticScrollRef.current = false;
          lastScrollTopRef.current = appliedTop;
          lastScrollHeightRef.current = el.scrollHeight;
          programmaticScrollTargetRef.current = appliedTop;
          programmaticScrollUntilRef.current = performance.now() + 140;
          syncChatScrolled(appliedTop > 4);
        } else {
          lastScrollTopRef.current = prevTop;
          lastScrollHeightRef.current = el.scrollHeight;
          syncChatScrolled(prevTop > 4);
        }
      }
    });
  }, [armFollowLatest, syncChatScrolled]);

  useEffect(() => () => {
    if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    if (followScrollRafRef.current !== null) cancelAnimationFrame(followScrollRafRef.current);
    clearProgrammaticScrollGuard();
  }, [clearProgrammaticScrollGuard]);

  // Keep pinned to the bottom when async layout settles after streaming finishes
  // (e.g. finalized message card swap, Mermaid SVG rendering, images loading, or
  // composer / checkpoint banner height changes) — only while followLatest is armed.
  useEffect(() => {
    if (!open) return;
    if (typeof ResizeObserver === 'undefined') return;
    const container = scrollWrapRef.current;
    const content = threadContentRef.current;
    if (!container && !content) return;
    const observer = new ResizeObserver(() => {
      if (followLatestRef.current) {
        scrollToBottom(false);
      }
    });
    if (container) observer.observe(container);
    if (content) observer.observe(content);
    return () => observer.disconnect();
  }, [open, messages.length === 0 && !activeTab.running, scrollToBottom]);

  useEffect(() => {
    if (!open) return;

    const previous = lastChatStateRef.current;
    const nextState: ThreadContentSnapshot = {
      conversationId,
      messageId: newestMessageId,
      messageCount: messages.length,
      running: activeTab.running,
      liveSteps: activeTab.liveSteps,
      liveContentLength: activeTab.liveContent.length,
    };
    lastChatStateRef.current = nextState;

    const action = resolveThreadEffectAction(previous, nextState, followLatestRef.current);
    if (action === 'force-bottom') {
      scrollToBottom(true);
    } else if (action === 'follow-bottom') {
      scrollToBottom(false);
    } else if (action === 'mark-unread') {
      setHasUnreadBelow(true);
    }
  }, [
    conversationId,
    newestMessageId,
    messages.length,
    activeTab.running,
    activeTab.liveSteps,
    activeTab.liveContent.length,
    open,
    scrollToBottom,
  ]);

  const updateTab = useCallback((key: string, updater: (t: OpenTab) => OpenTab) => {
    setTabs((prev) => prev.map((t) => (t.key === key ? updater(t) : t)));
  }, []);

  const persistConversations = useCallback((next: AgentConversationRecord[]) => {
    conversationsRef.current = next;
    setConversations(next);
    saveAgentConversations(next).catch(() => {});
  }, []);

  // ==================== Core LangChain Agent Execution ====================
  const executeTurnForTab = useCallback(
    async (
      tabKey: string,
      promptText: string,
      options?: {
        replaceFromUserMsgId?: string;
        retryAssistantMsgId?: string;
        scopeBookId?: string;
        quoteOverride?: string | null;
        imageOverride?: string | null;
        resumeCheckpoint?: AgentCheckpointRecord;
      }
    ) => {
      const trimmed = promptText.trim();
      if (!trimmed || abortControllersRef.current.has(tabKey)) return;
      if (!chatReady) {
        if (!options?.retryAssistantMsgId) {
          updateTab(tabKey, (tab) => tab.draft ? tab : { ...tab, draft: promptText });
        }
        onOpenAiSettings();
        return;
      }

      const quoteToInclude = options?.quoteOverride !== undefined ? options.quoteOverride : attachedQuote;
      const imageToUse = options?.imageOverride !== undefined ? options.imageOverride : attachedImage;
      const effectivePrompt = quoteToInclude
        ? translate("【选中原著片段】“{quoteToInclude}”\n\n{trimmed}", { quoteToInclude, trimmed })
        : trimmed;

      const effectiveScopeBookId = options?.scopeBookId ?? scopeBookId;
      const turnIsPrivate = Boolean(
        pageContext.book?.isPrivate
        || (effectiveScopeBookId !== 'all' && effectiveScopeBookId !== 'none' && bookMap.get(effectiveScopeBookId)?.isPrivate)
      );

      const currentTab = tabsRef.current.find((t) => t.key === tabKey);
      let convId = currentTab?.conversationId ?? null;
      let baseMessages: AgentMessage[] = [];

      if (convId) {
        const existing = conversationsRef.current.find((c) => c.id === convId);
        baseMessages = existing?.messages ?? [];
      } else {
        convId = uid('conv');
      }

      if (options?.replaceFromUserMsgId) {
        const idx = baseMessages.findIndex((m) => m.id === options.replaceFromUserMsgId);
        if (idx >= 0) baseMessages = baseMessages.slice(0, idx);
      } else if (options?.retryAssistantMsgId) {
        const idx = baseMessages.findIndex((m) => m.id === options.retryAssistantMsgId);
        if (idx >= 0) baseMessages = baseMessages.slice(0, idx);
      }

      const now = Date.now();
      const shouldAppendUser = !options?.retryAssistantMsgId;
      const userMsg: AgentMessage | null = shouldAppendUser
        ? {
            id: uid('ag_u'),
            role: 'user',
            content: effectivePrompt,
            ...(imageToUse ? { imageDataUrl: imageToUse } : {}),
            createdAt: now,
          }
        : null;

      const messagesBeforeRun = userMsg ? [...baseMessages, userMsg] : baseMessages;
      const title = deriveConversationTitle(messagesBeforeRun);

      const upsertConversation = (msgs: AgentMessage[]) => {
        const ts = Date.now();
        const prev = conversationsRef.current;
        const exists = prev.some((c) => c.id === convId);
        const updated: AgentConversationRecord = exists
          ? {
              ...prev.find((c) => c.id === convId)!,
              title: deriveConversationTitle(msgs),
              messages: msgs,
              updatedAt: ts,
            }
          : {
              id: convId!,
              title,
              messages: msgs,
              createdAt: now,
              updatedAt: ts,
            };
        const nextList = exists
          ? prev.map((c) => (c.id === convId ? updated : c))
          : [updated, ...prev];
        persistConversations(nextList);
      };

      upsertConversation(messagesBeforeRun);
      setAttachedQuote(null);
      setAttachedImage(null);
      setErrorBanner('');

      updateTab(tabKey, (t) => ({
        ...t,
        conversationId: convId,
        draft: options?.replaceFromUserMsgId ? '' : t.draft === promptText ? '' : t.draft,
        running: true,
        liveSteps: [],
        liveContent: '',
        editingMessageId: null,
        previousDraft: '',
      }));

      const activeResumeCheckpoint =
        !turnIsPrivate && options?.resumeCheckpoint && !options.resumeCheckpoint.isPrivateContext
          ? options.resumeCheckpoint
          : undefined;
      const runId = activeResumeCheckpoint?.runId ?? buildConversationRunId(convId!, uid('run'));
      const executedWriteKeys = new Set<string>(activeResumeCheckpoint?.executedWriteKeys ?? []);
      const checkpointBasePrompt = activeResumeCheckpoint?.userPrompt?.trim() || effectivePrompt;
      const runCreatedAt = activeResumeCheckpoint?.createdAt ?? now;
      let completedRounds = activeResumeCheckpoint?.round ?? 0;
      const latestAppliedSteers: string[] = [...(activeResumeCheckpoint?.appliedSteers ?? [])];

      // Clear stale checkpoints for this conversation once a new or resumed turn starts.
      // Never write any checkpoint state when the active or scoped book is private.
      if (!turnIsPrivate && convId) {
        clearConversationCheckpoints(checkpointStore, convId);
        bumpCheckpointRev();
      }

      const controller = new AbortController();
      const steeringChannel = createSteeringChannel();
      abortControllersRef.current.set(tabKey, controller);
      steeringChannelsRef.current.set(tabKey, steeringChannel);

      let latestSteps: AgentToolStep[] = [];
      const handleHarnessEvent = (event: HarnessEvent) => {
        if (event.type === 'turn_start') {
          // `turn_start(round=N)` means rounds 1..N-1 have completed; round N has only just begun.
          completedRounds = Math.max(completedRounds, Math.max(0, event.round - 1));
        } else if (event.type === 'steer_applied') {
          latestAppliedSteers.push(...event.messages);
        }
      };

      // Throttle streamed liveContent commits to ~32ms so long Markdown replies
      // stay smooth on 120Hz displays without saturating the main thread.
      const STREAM_COMMIT_INTERVAL_MS = 32;
      const pendingStreamRef = { current: null as string | null };
      const streamFrameRef = { current: null as number | null };
      const streamTimerRef = { current: null as number | null };
      let lastStreamCommitAt = 0;

      const flushPendingStream = () => {
        streamFrameRef.current = null;
        const latest = pendingStreamRef.current;
        if (latest === null) return;
        pendingStreamRef.current = null;
        lastStreamCommitAt = performance.now();
        updateTab(tabKey, (t) => (t.liveContent === latest ? t : { ...t, liveContent: latest }));
      };

      const scheduleStreamCommit = () => {
        if (streamFrameRef.current !== null || streamTimerRef.current !== null) return;
        const elapsed = performance.now() - lastStreamCommitAt;
        if (elapsed >= STREAM_COMMIT_INTERVAL_MS) {
          streamFrameRef.current = requestAnimationFrame(flushPendingStream);
        } else {
          streamTimerRef.current = window.setTimeout(() => {
            streamTimerRef.current = null;
            if (pendingStreamRef.current !== null && streamFrameRef.current === null) {
              streamFrameRef.current = requestAnimationFrame(flushPendingStream);
            }
          }, STREAM_COMMIT_INTERVAL_MS - elapsed);
        }
      };

      try {
        const { runReadingAgent } = await import('../agentEngine');
        controller.signal.throwIfAborted();
        const result = await runReadingAgent({
          prompt: effectivePrompt,
          history: !shouldAppendUser && baseMessages.at(-1)?.role === 'user' ? baseMessages.slice(0, -1) : baseMessages,
          ctx: {
            books,
            annotations,
            dailyStats,
            readerSettings,
            aiSettings,
            notesEnabled,
            webSearchEnabled: !turnIsPrivate && effectiveWebSearch,
            isPluginEnabled,
            scopeBookId: effectiveScopeBookId,
            activeBookId: pageContext.book?.id,
            activeChapterIndex: pageContext.chapterIndex,
            activeChapterTitle: pageContext.chapterTitle,
            currentConversationId: convId ?? undefined,
            askUserHandler: askUserBridge.createHandler(tabKey),
            grantStore,
            sessionId: convId || tabKey,
            onOpenBook,
            onStartListening,
            onToggleAudioPlay,
            onSetAudioRate,
            onSetEdgeVoice,
            onSetAudioEngine,
            onSetLocalVoice,
            onSetSleepTimer,
            onImportBook,
            onImportWebArticle,
            onUpdateReaderSettings,
            onAnnotationsMutated,
          },
          onStepsChange: (st) => {
            latestSteps = st;
            updateTab(tabKey, (t) => ({ ...t, liveSteps: st }));
          },
          onStreamText: (text) => {
            pendingStreamRef.current = text;
            scheduleStreamCommit();
          },
          imageDataUrl: imageToUse ?? undefined,
          signal: controller.signal,
          steering: steeringChannel,
          onHarnessEvent: handleHarnessEvent,
          runId,
          approvalHandler: approvalController.createHandler(tabKey),
          checkpointStore: turnIsPrivate ? undefined : checkpointStore,
          executedWriteKeys,
        });

        const assistantMsg: AgentMessage = {
          id: uid('ag_a'),
          role: 'assistant',
          content: result.content,
          steps: result.steps,
          citations: result.citations,
          ...(result.webSources.length > 0 ? { webSources: result.webSources } : {}),
          actionsTaken: result.actionsTaken,
          createdAt: Date.now(),
        };
        upsertConversation([...messagesBeforeRun, assistantMsg]);
        if (!turnIsPrivate && convId) {
          clearConversationCheckpoints(checkpointStore, convId);
          bumpCheckpointRev();
        }
        ragStatsFetchedBookCountRef.current = -1;
      } catch (err) {
        // Only treat the run as user-cancelled when our own AbortController was aborted
        // (e.g. clicking Stop, closing the tab, or unmounting). An internal network/SDK
        // AbortError with `controller.signal.aborted === false` is a real failure and
        // must surface its error message instead of being silently swallowed.
        const userAborted = controller.signal.aborted;
        if (!turnIsPrivate && convId) {
          const saved = checkpointStore.load(runId);
          const doneStepsCount = latestSteps.filter((step) => step.status === 'done').length;
          const mergedWriteKeys = Array.from(
            new Set([...executedWriteKeys, ...(saved?.executedWriteKeys ?? [])])
          );
          const mergedSteers = Array.from(
            new Set([...latestAppliedSteers, ...(saved?.appliedSteers ?? [])])
          );
          const evidenceIds = saved?.evidenceIds ?? [];
          const completedStepCount = Math.max(
            doneStepsCount,
            completedRounds,
            saved?.round ?? 0,
            mergedWriteKeys.length
          );
          const hasRecoverableProgress =
            completedStepCount > 0 ||
            mergedWriteKeys.length > 0 ||
            evidenceIds.length > 0;
          if (userAborted) {
            // Respect explicit cancellation: never resurface a resume banner after Stop.
            if (mergedWriteKeys.length > 0) {
              checkpointStore.save({
                runId,
                policyVersion: CHECKPOINT_POLICY_VERSION,
                status: 'cancelled',
                scopeBookId: effectiveScopeBookId,
                isPrivateContext: false,
                userPrompt: checkpointBasePrompt,
                round: completedStepCount,
                appliedSteers: mergedSteers,
                evidenceIds,
                executedWriteKeys: mergedWriteKeys,
                errorMessage: 'aborted',
                createdAt: saved?.createdAt ?? runCreatedAt,
                updatedAt: Date.now(),
              });
            } else {
              checkpointStore.delete(runId);
            }
          } else if (hasRecoverableProgress) {
            checkpointStore.save({
              runId,
              policyVersion: CHECKPOINT_POLICY_VERSION,
              status: 'failed',
              scopeBookId: effectiveScopeBookId,
              isPrivateContext: false,
              userPrompt: checkpointBasePrompt,
              round: completedStepCount,
              appliedSteers: mergedSteers,
              evidenceIds,
              executedWriteKeys: mergedWriteKeys,
              errorMessage: err instanceof Error ? err.message : String(err),
              createdAt: saved?.createdAt ?? runCreatedAt,
              updatedAt: Date.now(),
            });
          } else {
            checkpointStore.delete(runId);
          }
          bumpCheckpointRev();
        }
        if (!userAborted) {
          const errMsg: AgentMessage = {
            id: uid('ag_err'),
            role: 'assistant',
            content: translate("**暂时无法完成**：{message}\n\n请前往「我的 → 设置」检查账号或连接配置。", { message: (err as Error).message }),
            steps: latestSteps,
            createdAt: Date.now(),
          };
          upsertConversation([...messagesBeforeRun, errMsg]);
        }
      } finally {
        abortControllersRef.current.delete(tabKey);
        steeringChannelsRef.current.delete(tabKey);
        approvalController.cancelTab(tabKey, 'run_finished');
        askUserBridge.cancelTab(tabKey);
        // Cancel any pending throttle timer or animation frame so a late token
        // cannot resurrect the answer after the run has already been finalized.
        if (streamTimerRef.current !== null) {
          window.clearTimeout(streamTimerRef.current);
          streamTimerRef.current = null;
        }
        if (streamFrameRef.current !== null) {
          cancelAnimationFrame(streamFrameRef.current);
          streamFrameRef.current = null;
        }
        pendingStreamRef.current = null;
        const remainingSteers = steeringChannel.drain();
        updateTab(tabKey, t => ({
          ...t,
          running: false,
          liveSteps: [],
          liveContent: '',
          unread: activeTabKeyRef.current !== tabKey || t.unread,
          pendingQueue: remainingSteers.length > 0
            ? [...remainingSteers.map((content) => ({ id: uid('pq'), content, mode: 'steer' as const })), ...t.pendingQueue]
            : t.pendingQueue,
        }));
      }
    },
    [
      aiSettings,
      approvalController,
      askUserBridge,
      bookMap,
      bumpCheckpointRev,
      chatReady,
      checkpointStore,
      grantStore,
      onOpenAiSettings,
      annotations,
      attachedImage,
      attachedQuote,
      books,
      dailyStats,
      effectiveWebSearch,
      notesEnabled,
      isPluginEnabled,
      onAnnotationsMutated,
      onImportBook,
      onImportWebArticle,
      onOpenBook,
      onSetAudioEngine,
      onSetAudioRate,
      onSetEdgeVoice,
      onSetLocalVoice,
      onSetSleepTimer,
      onStartListening,
      onToggleAudioPlay,
      onUpdateReaderSettings,
      pageContext.book?.id,
      pageContext.book?.isPrivate,
      pageContext.chapterIndex,
      pageContext.chapterTitle,
      persistConversations,
      readerSettings,
      scopeBookId,
      updateTab,
    ]
  );

  const handleResumeCheckpoint = useCallback(
    (checkpoint: AgentCheckpointRecord) => {
      if (activeTab.running || isPrivateContext) return;
      if (!chatReady) {
        onOpenAiSettings();
        return;
      }
      const resumePrompt = buildResumePromptFromCheckpoint(checkpoint, { locale });
      const resumeScope =
        checkpoint.scopeBookId === 'all' || checkpoint.scopeBookId === 'none'
          ? checkpoint.scopeBookId
          : checkpoint.scopeBookId && bookMap.has(checkpoint.scopeBookId) && !bookMap.get(checkpoint.scopeBookId)?.isPrivate
            ? checkpoint.scopeBookId
            : scopeBookId;
      scrollToBottom(true);
      void executeTurnForTab(activeTab.key, resumePrompt, {
        quoteOverride: null,
        imageOverride: null,
        scopeBookId: resumeScope,
        resumeCheckpoint: checkpoint,
      });
    },
    [
      activeTab.key,
      activeTab.running,
      bookMap,
      chatReady,
      executeTurnForTab,
      isPrivateContext,
      locale,
      onOpenAiSettings,
      scopeBookId,
      scrollToBottom,
    ]
  );

  const handleDismissCheckpoint = useCallback(
    (checkpoint: AgentCheckpointRecord) => {
      checkpointStore.delete(checkpoint.runId);
      if (conversationId) {
        clearConversationCheckpoints(checkpointStore, conversationId);
      }
      bumpCheckpointRev();
    },
    [bumpCheckpointRev, checkpointStore, conversationId]
  );

  useEffect(() => {
    if (!open || !chatReady) return;
    for (const tab of tabs) {
      const head = tab.pendingQueue[0];
      if (!head || tab.running || abortControllersRef.current.has(tab.key)) continue;
      updateTab(tab.key, t => ({ ...t, pendingQueue: t.pendingQueue.filter(item => item.id !== head.id) }));
      void executeTurnForTab(tab.key, head.content, { quoteOverride: null });
    }
  }, [open, chatReady, tabs, updateTab, executeTurnForTab]);

  // Handle external launch payload (e.g., Reader text selection "AI 问书")
  useEffect(() => {
    if (!open || !launchPayload || launchPayload.seq === consumedLaunchSeqRef.current) return;
    consumedLaunchSeqRef.current = launchPayload.seq;
    if (launchPayload.bookId) setScopeBookId(launchPayload.bookId);
    showChat();
    if (launchPayload.quote) setAttachedQuote(launchPayload.quote);
    if (launchPayload.imageDataUrl) setAttachedImage(launchPayload.imageDataUrl);
    if (launchPayload.prompt) {
      if (launchPayload.autoSend && !activeTab.running) {
        scrollToBottom(true);
        void executeTurnForTab(activeTab.key, launchPayload.prompt, {
          quoteOverride: launchPayload.quote ?? null,
          imageOverride: launchPayload.imageDataUrl ?? null,
          scopeBookId: launchPayload.bookId,
        });
      } else {
        updateTab(activeTab.key, (t) => ({ ...t, draft: launchPayload.prompt ?? '' }));
      }
    }
    onConsumeLaunch?.(launchPayload.seq);
  }, [activeTab.key, activeTab.running, executeTurnForTab, launchPayload, onConsumeLaunch, open, scrollToBottom, showChat, updateTab]);

  // ==================== Tab Management (up to 8 tabs) ====================
  const handleNewTab = () => {
    if (tabs.length >= TAB_LIMIT) {
      setErrorBanner(translate("最多同时打开 {TAB_LIMIT} 个对话标签，请先关闭一个标签（历史记录会保留）", { TAB_LIMIT }));
      return;
    }
    const fresh = createEmptyTab();
    setTabs((prev) => [...prev, fresh]);
    setActiveTabKey(fresh.key);
    showChat();
    setErrorBanner('');
    requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
  };

  const handleActivateTab = (key: string) => {
    setActiveTabKey(key);
    showChat();
    updateTab(key, (t) => ({ ...t, unread: false }));
  };

  const handleCloseTab = (key: string) => {
    abortControllersRef.current.get(key)?.abort();
    abortControllersRef.current.delete(key);
    steeringChannelsRef.current.delete(key);
    approvalController.cancelTab(key);
    askUserBridge.cancelTab(key);
    const currentTabs = tabsRef.current;
    const closedTab = currentTabs.find((t) => t.key === key);
    if (
      closedTab?.conversationId &&
      !currentTabs.some((t) => t.key !== key && t.conversationId === closedTab.conversationId)
    ) {
      grantStore.clearSession(closedTab.conversationId);
    }
    grantStore.clearSession(key);
    if (currentTabs.length <= 1) {
      const fresh = createEmptyTab();
      setTabs([fresh]);
      setActiveTabKey(fresh.key);
      return;
    }
    const idx = currentTabs.findIndex((t) => t.key === key);
    const next = currentTabs.filter((t) => t.key !== key);
    setTabs(next);
    if (activeTabKeyRef.current === key) {
      const replacement = next[Math.min(Math.max(0, idx), next.length - 1)];
      if (replacement) setActiveTabKey(replacement.key);
    }
  };

  const handleOpenHistoryConversation = (convId: string) => {
    const existingTab = tabs.find((t) => t.conversationId === convId);
    if (existingTab) {
      handleActivateTab(existingTab.key);
      showChat();
      return;
    }
    if (!activeTab.conversationId && !activeTab.draft.trim() && !activeTab.running) {
      updateTab(activeTab.key, (t) => ({ ...t, conversationId: convId, unread: false }));
      showChat();
      return;
    }
    if (tabs.length >= TAB_LIMIT) {
      setErrorBanner(translate("最多同时打开 {TAB_LIMIT} 个对话标签，请先关闭一个标签", { TAB_LIMIT }));
      showChat();
      return;
    }
    const newTab = { ...createEmptyTab(), conversationId: convId };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabKey(newTab.key);
    showChat();
  };

  const handleDeleteConversation = (convId: string) => {
    clearConversationCheckpoints(checkpointStore, convId);
    grantStore.clearSession(convId);
    bumpCheckpointRev();
    persistConversations(conversations.filter((c) => c.id !== convId));
    const openMatch = tabs.find((t) => t.conversationId === convId);
    if (openMatch) handleCloseTab(openMatch.key);
    setConfirmDeleteId(null);
  };

  // ==================== Slash Commands (exact UniApp-personal UX!) ====================
  const slashCommands = useMemo(() => {
    const bookName = pageContext.book?.title ?? visibleBooks[0]?.title ?? translate("当前书籍");
    const shortTitle = formatShortBookTitle(bookName, 14);
    return [
      {
        key: translate("查书"),
        label: translate("在书库中查找原句"),
        icon: Search,
        prompt: translate("帮我在《{shortTitle}》中检索关于核心原理与实践方法的原著论述，并给出精准出处。", { shortTitle }),
      },
      {
        key: translate("总结"),
        label: translate("精读总结当前章节"),
        icon: FileText,
        prompt: translate("精读《{shortTitle}》当前章节原文，提炼结构脉络与核心观点。", { shortTitle }),
      },
      ...(notesEnabled
        ? [{
            key: translate("笔记"),
            label: translate("提炼原著并写入笔记"),
            icon: BookmarkPlus,
            prompt: translate("帮我从《{shortTitle}》检索最核心的养生或方法论原句，总结要点并直接写入我的读书笔记。", { shortTitle }),
          }]
        : []),
      {
        key: translate("计划"),
        label: translate("定制每日阅读计划"),
        icon: Layers,
        prompt: translate("查看我的阅读习惯与书架进度，为《{shortTitle}》制定一份切实可行的每日阅读与听书计划。", { shortTitle }),
      },
      {
        key: translate("听书"),
        label: translate("自然语言操控听书"),
        icon: Headphones,
        prompt: translate("帮我用云健主播 1.25 倍速朗读《{shortTitle}》，并设置 30 分钟睡前定时。", { shortTitle }),
      },
      {
        key: translate("排版"),
        label: translate("一句话调字号与护眼色"),
        icon: Sparkles,
        prompt: translate("把字号调到 21px 并换成暖纸背景。"),
      },
      ...(effectiveWebSearch
        ? [{
            key: translate("联网"),
            label: translate("联网搜索并整理权威来源"),
            icon: Globe,
            prompt: translate("帮我联网搜索与《{shortTitle}》相关的作者背景与最新讨论，并附上来源链接。", { shortTitle }),
          }]
        : []),
      {
        key: translate("知识库"),
        label: translate("打开书库知识索引"),
        icon: Database,
        prompt: '__OPEN_RAG__',
      },
    ];
  }, [effectiveWebSearch, locale, notesEnabled, pageContext.book?.title, visibleBooks]);

  const slashQuery = /^\/[^\n]*$/.test(activeTab.draft) ? activeTab.draft.slice(1).trim() : null;
  const filteredCommands = useMemo(
    () =>
      slashCommands.filter(
        (cmd) =>
          slashQuery === null ||
          !slashQuery ||
          `${cmd.key}${cmd.label}`.toLowerCase().includes(slashQuery.toLowerCase())
      ),
    [slashCommands, slashQuery]
  );
  const showCommands =
    !activeTab.editingMessageId &&
    (commandsOpen || (slashQuery !== null && dismissedSlash !== activeTab.draft));

  const keepComposerFocus = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (event.button === 0 && document.activeElement === composerRef.current) event.preventDefault();
  };

  useEffect(() => {
    if (!mobileToolsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (mobileToolsMenuRef.current?.contains(target)) return;
      if (mobileToolsTriggerRef.current?.contains(target)) return;
      setMobileToolsOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [mobileToolsOpen]);

  useEffect(() => {
    if (!showCommands) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (commandMenuRef.current?.contains(target)) return;
      if (commandTriggerRef.current?.contains(target)) return;
      if (slashQuery !== null && composerRef.current?.contains(target)) return;
      setCommandsOpen(false);
      setDismissedSlash(activeTab.draft);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [showCommands, slashQuery, activeTab.draft]);

  useEffect(() => {
    if (!contextOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (contextPickerRef.current?.contains(target)) return;
      if (contextTriggerRef.current?.contains(target)) return;
      setContextOpen(false);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [contextOpen]);

  // Smooth auto-growing composer height: sleek 1 line on phones when idle,
  // growing naturally up to 132px (or 240px when expanded) without double scrollHeight reflows.
  const keepMounted = embedded || open;
  useLayoutEffect(() => {
    const el = composerRef.current;
    if (!el) return;
    const prev = composerResizeRef.current;
    const draft = activeTab.draft;
    const maxPx = composeExpanded ? 240 : 132;
    const sameElement = prev.el === el;
    if (!sameElement) {
      prev.el = el;
      prev.height = null;
      prev.overflow = '';
    }

    if (!draft) {
      if (prev.height !== null) {
        el.style.height = '';
        prev.height = null;
      }
      if (prev.overflow !== 'hidden') {
        el.style.overflowY = 'hidden';
        prev.overflow = 'hidden';
      }
      prev.draft = '';
      prev.expanded = composeExpanded;
      prev.tabKey = activeTab.key;
      return;
    }

    const canOnlyGrow =
      sameElement
      && prev.expanded === composeExpanded
      && prev.tabKey === activeTab.key
      && draft.startsWith(prev.draft);

    if (!canOnlyGrow) {
      el.style.height = 'auto';
    }
    const contentHeight = el.scrollHeight;
    const nextPx = Math.min(maxPx, Math.max(26, contentHeight));
    const nextOverflow: 'auto' | 'hidden' = contentHeight > maxPx ? 'auto' : 'hidden';

    if (!canOnlyGrow || prev.height !== nextPx) {
      el.style.height = `${nextPx}px`;
      prev.height = nextPx;
    }
    if (prev.overflow !== nextOverflow) {
      el.style.overflowY = nextOverflow;
      prev.overflow = nextOverflow;
    }
    prev.draft = draft;
    prev.expanded = composeExpanded;
    prev.tabKey = activeTab.key;
  }, [activeTab.draft, composeExpanded, activeTab.key, keepMounted]);

  const insertCommand = (idx: number) => {
    const cmd = filteredCommands[idx];
    if (!cmd) return;
    setCommandsOpen(false);
    setCommandIndex(0);
    if (cmd.prompt === '__OPEN_RAG__') {
      updateTab(activeTab.key, (t) => ({ ...t, draft: '' }));
      onOpenAiSettings('knowledge');
      return;
    }
    const existing = slashQuery === null ? activeTab.draft.trim() : '';
    const nextDraft = existing ? `${existing}\n${cmd.prompt}` : cmd.prompt;
    updateTab(activeTab.key, (t) => ({ ...t, draft: nextDraft }));
  };

  // ==================== Submit / Queue / Edit / Retry ====================
  const handleSubmit = (e?: React.FormEvent) => {
    e?.preventDefault();
    const text = activeTab.draft.trim();
    if (!text) return;
    if (!chatReady) {
      onOpenAiSettings();
      return;
    }

    if (activeTab.running) {
      // Live in-turn steering (Pi / Codex harness pattern): inject guidance directly
      // into the running harness without aborting gathered RAG citations or tool results.
      if (sendMode === 'steer') {
        const channel = steeringChannelsRef.current.get(activeTab.key);
        if (channel) {
          channel.push(text);
          updateTab(activeTab.key, (t) => ({ ...t, draft: '' }));
        } else {
          abortControllersRef.current.get(activeTab.key)?.abort();
          updateTab(activeTab.key, (t) => ({
            ...t,
            draft: '',
            pendingQueue: [{ id: uid('pq'), content: text, mode: 'steer' }, ...t.pendingQueue],
          }));
        }
      } else {
        updateTab(activeTab.key, (t) => ({
          ...t,
          draft: '',
          pendingQueue: [...t.pendingQueue, { id: uid('pq'), content: text, mode: 'queue' }],
        }));
      }
      return;
    }

    if (activeTab.editingMessageId) {
      const editId = activeTab.editingMessageId;
      scrollToBottom(true);
      void executeTurnForTab(activeTab.key, text, { replaceFromUserMsgId: editId });
      return;
    }

    scrollToBottom(true);
    void executeTurnForTab(activeTab.key, text);
  };

  const handleBeginEditMessage = (messageId: string) => {
    const target = messages.find((m) => m.id === messageId && m.role === 'user');
    if (!target || activeTab.running) return;
    updateTab(activeTab.key, (t) => ({
      ...t,
      editingMessageId: messageId,
      previousDraft: t.draft,
      draft: target.content,
    }));
    requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
  };

  const handleCancelEdit = () => {
    updateTab(activeTab.key, (t) => ({
      ...t,
      draft: t.previousDraft,
      editingMessageId: null,
      previousDraft: '',
    }));
  };

  const handleRetryAssistant = (assistantMsgId: string) => {
    if (activeTab.running) return;
    const idx = messages.findIndex((m) => m.id === assistantMsgId);
    if (idx <= 0) return;
    const prevUser = [...messages.slice(0, idx)].reverse().find((m) => m.role === 'user');
    if (!prevUser) return;
    scrollToBottom(true);
    void executeTurnForTab(activeTab.key, prevUser.content, {
      retryAssistantMsgId: assistantMsgId,
      quoteOverride: null,
    });
  };

  // ==================== Grouped History (今天 / 近 7 天 / 更早) ====================
  const historyGroups = useMemo(() => {
    const q = historyQuery.trim().toLowerCase();
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const t0 = todayStart.getTime();
    const groups: Array<{ title: string; items: AgentConversationRecord[] }> = [
      { title: translate("今天"), items: [] },
      { title: translate("近 7 天"), items: [] },
      { title: translate("更早"), items: [] },
    ];
    for (const c of [...conversations].sort((a, b) => b.updatedAt - a.updatedAt)) {
      if (q && !c.title.toLowerCase().includes(q)) continue;
      if (c.updatedAt >= t0) groups[0].items.push(c);
      else if (c.updatedAt >= t0 - 7 * 86400000) groups[1].items.push(c);
      else groups[2].items.push(c);
    }
    return groups.filter((g) => g.items.length > 0);
  }, [locale, conversations, historyQuery]);

  // ==================== Context-Aware Welcome Suggestions ====================
  const welcomeSuggestions = useMemo(() => {
    const focusBook = pageContext.book ?? visibleBooks[0];
    const shortTitle = focusBook ? formatShortBookTitle(focusBook.title, 14) : translate("本地书籍");
    if (pageContext.area === 'reader' && focusBook) {
      return [
        {
          icon: Search,
          text: translate("查找《{shortTitle}》核心观点", { shortTitle }),
          prompt: translate("帮我在《{shortTitle}》中检索与当前章节相关的核心原著论述并列出出处", { shortTitle }),
        },
        {
          icon: Layers,
          text: translate("梳理《{shortTitle}》已读脉络", { shortTitle }),
          prompt: translate("帮我梳理《{shortTitle}》到目前为止的章节脉络与核心推进", { shortTitle }),
        },
        ...(notesEnabled
          ? [{
              icon: BookmarkPlus,
              text: translate("提炼本章要点并写入我的笔记"),
              prompt: translate("精读《{shortTitle}》当前章节，提炼最值得记住的一句原著并写入我的读书笔记", { shortTitle }),
            }]
          : []),
      ];
    }
    return [
      {
        icon: Search,
        text: focusBook ? translate("检索《{shortTitle}》核心要点", { shortTitle }) : translate("全书库语义检索"),
        prompt: focusBook
          ? translate("帮我在《{shortTitle}》中检索关于核心原理与实践方法的原著论述", { shortTitle })
          : translate("检索书架中关于核心思想与方法论的原著片段"),
      },
      {
        icon: Layers,
        text: translate("结合我的阅读打卡制定每日阅读计划"),
        prompt: translate("查看我的阅读习惯与书架进度，为《{shortTitle}》制定一份每日阅读计划", { shortTitle }),
      },
      {
        icon: Headphones,
        text: translate("用云健主播 1.25 倍速听书并定时 30 分钟"),
        prompt: translate("帮我用云健主播 1.25 倍速听书，并设置 30 分钟睡前定时"),
      },
      {
        icon: Sparkles,
        text: translate("把阅读字号调到 21px 并使用暖纸背景"),
        prompt: translate("把阅读字号调到 21px，并换成暖纸背景"),
      },
    ];
  }, [locale, notesEnabled, pageContext.area, pageContext.book, visibleBooks]);

  // ==================== RAG Playground Actions ====================
  const getCitationTarget = async (hit: RagSearchResult) => {
    const book = bookMap.get(hit.bookId);
    const source = book && !book.isPrivate ? await resolveCitationSource(hit) : undefined;
    if (!book || !source) throw new Error(translate("未能定位这段原文，请重新检索。"));
    return { book, source };
  };

  const handleOpenCitation = async (hit: RagSearchResult) => {
    try {
      const { book, source } = await getCitationTarget(hit);
      if (!embedded) onClose();
      onOpenBook(book, hit.chapterIndex, source.blockIndex, source.startOffset);
    } catch {
      onToast(translate("未能定位这段原文，请重新检索。"));
    }
  };

  const handleSaveCitationAsNote = async (hit: RagSearchResult) => {
    try {
      const { source } = await getCitationTarget(hit);
      const { quote, blockIndex, startOffset } = source;
      const now = Date.now();
      const anno: Annotation = {
        id: uid('anno'),
        bookId: hit.bookId,
        chapterIndex: hit.chapterIndex,
        chapterTitle: hit.chapterTitle,
        blockIndex,
        startOffset,
        endOffset: startOffset + quote.length,
        quote,
        style: 'wavy',
        color: 'blue',
        thoughts: [
          {
            id: uid('th'),
            content: hit.matchMode === 'excerpt' ? translate("章节原文") : translate("从书库查找并收藏（匹配度 {value1}%）", { value1: Math.round(hit.score * 100) }),
            createdAt: now,
            updatedAt: now,
            isAi: true,
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      await saveAnnotation(anno);
      await onAnnotationsMutated();
      onToast(translate("已存为读书笔记"));
    } catch (err) {
      onToast(err instanceof Error ? err.message : translate("操作失败，请稍后重试。"));
    }
  };

  const handleSendCardPrompt = (prompt: string) => {
    const text = prompt.trim();
    if (!text) return;
    if (!chatReady) {
      onOpenAiSettings();
      return;
    }
    if (activeTab.running || abortControllersRef.current.has(activeTab.key)) {
      updateTab(activeTab.key, (t) => ({
        ...t,
        pendingQueue: [...t.pendingQueue, { id: uid('pq'), content: text, mode: 'queue' }],
      }));
      return;
    }
    scrollToBottom(true);
    void executeTurnForTab(activeTab.key, text, { quoteOverride: null, imageOverride: null });
  };

  const handleOpenWebUrl = useCallback(
    (url: string) => {
      if (onOpenWebUrl) {
        if (!embedded) onClose();
        void onOpenWebUrl(url);
      }
    },
    [embedded, onClose, onOpenWebUrl],
  );

  const messageActions = useRef<AgentMessageActions | null>(null);
  const stableSaveCitationAsNote = useCallback((hit: RagSearchResult) => {
    messageActions.current?.onSaveCitationAsNote?.(hit);
  }, []);
  useLayoutEffect(() => {
    // Keep transcript rows stable while the composer and live tool progress change.
    messageActions.current = {
      onCopy: async (content) => {
        try {
          await navigator.clipboard.writeText(content);
          onToast(translate("内容已复制"));
        } catch {
          onToast(translate("复制失败"));
        }
      },
      onBeginEdit: handleBeginEditMessage,
      onRetryMessage: handleRetryAssistant,
      onOpenCitation: handleOpenCitation,
      onOpenUrl: onOpenWebUrl ? handleOpenWebUrl : undefined,
      onSaveCitationAsNote: notesEnabled ? handleSaveCitationAsNote : undefined,
      onSendPrompt: handleSendCardPrompt,
    };
  });
  // Keep imperative scroll-fade attributes in sync on tab/empty-state transitions.
  useEffect(() => {
    if (!keepMounted) return;
    syncChatScrolled((scrollWrapRef.current?.scrollTop ?? 0) > 4);
  }, [keepMounted, activeTab.key, messages.length === 0, syncChatScrolled]);

  const handleLatestTimelineCollapsed = useCallback(() => {
    scrollToBottom(true);
  }, [scrollToBottom]);

  // When embedded inside the workspace `KeptPage`, keep the panel and message list mounted
  // while hidden (`visibility: hidden; contain: layout style paint`) so switching to/from
  // the AI tab is instant instead of tearing down and re-parsing the full chat DOM every tap.
  const renderedMessages = useMemo(() => {
    if (!keepMounted) return null;
    const deferCutoff = messages.length - 6;
    const lastIdx = messages.length - 1;
    return messages.map((message, idx) => {
      const isError = message.id.startsWith('ag_err');
      return (
        <AgentConversationMessage
          key={message.id}
          message={message}
          bookMap={stableBookMap}
          showAvatar={showMessageAvatars}
          isError={isError}
          deferred={idx < deferCutoff}
          actions={messageActions}
          onSaveCitationAsNote={notesEnabled ? stableSaveCitationAsNote : undefined}
          onTimelineCollapsed={idx === lastIdx ? handleLatestTimelineCollapsed : undefined}
        />
      );
    });
  }, [keepMounted, messages, stableBookMap, showMessageAvatars, notesEnabled, stableSaveCitationAsNote, handleLatestTimelineCollapsed]);

  const scopeBook = scopeBookId !== 'all' && scopeBookId !== 'none' ? stableBookMap.get(scopeBookId) : null;

  const historyDrawer = (
    <AgentHistoryDrawer
      open={keepMounted && historyOpen}
      conversationsCount={conversations.length}
      historyQuery={historyQuery}
      historyGroups={historyGroups}
      activeConversationId={activeTab.conversationId}
      confirmDeleteId={confirmDeleteId}
      onClose={showChat}
      onChangeHistoryQuery={setHistoryQuery}
      onOpenConversation={handleOpenHistoryConversation}
      onConfirmDelete={handleDeleteConversation}
      onCancelDelete={() => setConfirmDeleteId(null)}
      onRequestDelete={setConfirmDeleteId}
    />
  );

  const conversationTabs = !shortWindow && (tabs.length > 1 || Boolean(activeTab.conversationId));

  const panel = keepMounted && (
    <section
      ref={windowRef}
      data-keyboard-chat=""
      role={embedded ? 'region' : 'dialog'}
      aria-label={translate("AI")}
      aria-modal={embedded ? undefined : 'false'}
      style={embedded ? undefined : computedStyle}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (showCommands) {
            setCommandsOpen(false);
            setDismissedSlash(activeTab.draft);
          } else if (mobileToolsOpen) {
            setMobileToolsOpen(false);
          } else if (contextOpen) {
            setContextOpen(false);
          } else if (historyOpen) {
            showChat();
          } else if (!embedded) {
            onClose();
          }
        }
      }}
      className={
        embedded
          ? 'plip-aura-surface relative flex h-full w-full min-w-0 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)] select-none'
          : `fixed z-[var(--plip-z-agent)] flex flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)] select-none ${
              compactWindow
                ? 'plip-agent-compact-window plip-safe-x rounded-none shadow-none'
                : 'rounded-2xl shadow-[var(--plip-drawer-shadow)]'
            }`
      }
    >
      {/* ==================== 1. Header & Conversation Strip ==================== */}
      <AgentHeaderStrip
        headerWrapRef={headerWrapRef}
        embedded={embedded}
        compactWindow={compactWindow}
        expanded={expanded}
        chatReady={chatReady}
        aiSettings={aiSettings}
        historyOpen={historyOpen}
        conversationTabs={conversationTabs}
        tabs={tabs}
        activeTabKey={activeTab.key}
        conversations={conversations}
        onStartDrag={startDrag}
        onOpenAiSettings={onOpenAiSettings}
        onToggleHistory={() => (historyOpen ? showChat() : showHistory())}
        onNewTab={handleNewTab}
        onToggleExpand={handleToggleExpand}
        onClose={onClose}
        onActivateTab={handleActivateTab}
        onCloseTab={handleCloseTab}
      />

      {/* ==================== 3. Main Body ==================== */}
      <div
        className={`plip-agent-body flex min-h-0 flex-1 flex-col gap-2 overflow-hidden ${
          embedded ? 'plip-page-gutter w-full' : 'px-4 sm:px-5 pb-3'
        }`}
      >
        {/* Error Banner */}
        {errorBanner && (
          <div
            role="alert"
            className="mt-2 flex shrink-0 items-center gap-2 rounded-lg bg-[var(--plip-danger-soft)] px-3 py-2 text-xs text-[var(--plip-danger)]"
          >
            <CircleAlert className="h-4 w-4 shrink-0" />
            <span className="flex-1 min-w-0 break-words">{errorBanner}</span>
            <button
              type="button"
              aria-label={translate("关闭")}
              onClick={() => setErrorBanner('')}
              className="plip-close-button plip-close-clear grid shrink-0 place-items-center text-[var(--plip-danger)]/80 hover:bg-[var(--plip-danger)]/10 hover:text-[var(--plip-danger)] cursor-pointer"
            >
              <X aria-hidden="true" />
            </button>
          </div>
        )}

        {/* ==================== Chat Thread & Composer ==================== */}
        <div className="relative flex min-h-0 flex-1">
          <div className="plip-agent-chat-layer flex min-h-0 min-w-0 flex-1 flex-col">
                <>
                  <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
                    <div
                      ref={scrollViewportRef}
                      style={{ '--plip-mask-bottom': '28px' } as React.CSSProperties}
                      className="plip-scroll-viewport relative flex min-h-0 min-w-0 flex-1 flex-col"
                    >
                    <div
                      ref={scrollWrapRef}
                      onWheel={() => {
                        lastUserScrollInputAtRef.current = performance.now();
                        clearProgrammaticScrollGuard();
                      }}
                      onTouchStart={() => {
                        lastUserScrollInputAtRef.current = performance.now();
                        clearProgrammaticScrollGuard();
                      }}
                      onTouchMove={() => {
                        lastUserScrollInputAtRef.current = performance.now();
                        clearProgrammaticScrollGuard();
                      }}
                      onPointerDown={(event) => {
                        // Only treat dragging the scroll container/scrollbar itself as user scroll
                        // input; clicking an inline button (e.g. collapsing the execution timeline)
                        // must never be mistaken for an intentional upward scroll.
                        if (event.target === scrollWrapRef.current) {
                          lastUserScrollInputAtRef.current = performance.now();
                          clearProgrammaticScrollGuard();
                        }
                      }}
                      onScroll={() => {
                        if (isProgrammaticScrollRef.current) return;
                        const el = scrollWrapRef.current;
                        if (!el) return;
                        const now = performance.now();
                        const programmaticTarget = programmaticScrollTargetRef.current;
                        if (programmaticTarget !== null) {
                          const currentTop = el.scrollTop;
                          if (now <= programmaticScrollUntilRef.current && Math.abs(currentTop - programmaticTarget) <= 4) {
                            clearProgrammaticScrollGuard();
                            lastScrollTopRef.current = currentTop;
                            lastScrollHeightRef.current = el.scrollHeight;
                            return;
                          }
                          if (now > programmaticScrollUntilRef.current) {
                            clearProgrammaticScrollGuard();
                          }
                        }
                        const userInitiated = now - lastUserScrollInputAtRef.current <= 1200;
                        const update = resolveThreadScrollFollowOnScroll({
                          scrollTop: el.scrollTop,
                          prevScrollTop: lastScrollTopRef.current,
                          scrollHeight: el.scrollHeight,
                          prevScrollHeight: lastScrollHeightRef.current || undefined,
                          clientHeight: el.clientHeight,
                          currentFollow: followLatestRef.current,
                          running: activeTabRunningRef.current,
                          userInitiated,
                        });
                        lastScrollTopRef.current = el.scrollTop;
                        lastScrollHeightRef.current = el.scrollHeight;
                        followLatestRef.current = update.nextFollow;
                        if (update.shouldCancelPendingFollow && scrollRafRef.current !== null && !forceScrollPendingRef.current) {
                          cancelAnimationFrame(scrollRafRef.current);
                          scrollRafRef.current = null;
                        }
                        if (followScrollRafRef.current !== null) return;
                        followScrollRafRef.current = requestAnimationFrame(() => {
                          followScrollRafRef.current = null;
                          const currentEl = scrollWrapRef.current;
                          if (!currentEl) return;
                          syncChatScrolled(currentEl.scrollTop > 4);
                          const nextFollow = followLatestRef.current;
                          setFollowLatest((current) => (current === nextFollow ? current : nextFollow));
                          if (nextFollow) setHasUnreadBelow((current) => (current ? false : current));
                        });
                      }}
                      aria-label={translate("AI 对话记录")}
                      className={`plip-motion-page plip-agent-thread [overflow-anchor:none] min-w-0 w-full flex-1 overflow-y-auto overflow-x-hidden overscroll-y-contain px-0.5 pb-9 ${
                        conversationTabs ? 'pt-9' : 'pt-3'
                      }`}
                    >
                      {messages.length === 0 && !activeTab.running ? (
                        /* Calm UniApp-personal Welcome Screen */
                        <section
                          className={
                            embedded
                              ? 'w-full pt-4 pb-4'
                              : 'mx-auto max-w-[420px] pt-5 sm:pt-8 pb-4 px-1'
                          }
                        >
                          <h3 className="mb-3 text-[18px] font-semibold tracking-tight text-[var(--plip-ink)]">
                            {pageContext.area === 'reader' && pageContext.book
                              ? translate("围绕《{value1}》想探讨什么？", { value1: formatShortBookTitle(pageContext.book.title, 14) })
                              : translate("今天想处理什么阅读任务？")}
                          </h3>
                          <div
                            className={
                              embedded ? 'plip-agent-suggestions grid grid-cols-1 gap-2.5 @[520px]/page:grid-cols-2 @[1180px]/page:grid-cols-4' : 'space-y-2'
                            }
                          >
                            {welcomeSuggestions.map((sug) => {
                              const Icon = sug.icon;
                              return (
                                <button
                                  key={sug.text}
                                  type="button"
                                  onClick={() => {
                                    scrollToBottom(true);
                                    void executeTurnForTab(activeTab.key, sug.prompt);
                                  }}
                                  className="plip-eink-card group flex w-full items-center gap-2.5 rounded-xl bg-[var(--plip-card-bg)] px-3 py-2.5 text-left text-[12.5px] text-[var(--plip-ink)] shadow-[var(--plip-settings-card-shadow)] transition-shadow hover:shadow-[var(--plip-toolbar-shadow)] cursor-pointer"
                                >
                                  <Icon className="h-4 w-4 shrink-0 text-[var(--plip-ink-muted)] group-hover:text-[var(--plip-accent)]" />
                                  <span className="flex-1 min-w-0 leading-snug">{sug.text}</span>
                                  <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-[var(--plip-ink-muted)] group-hover:text-[var(--plip-accent)]" />
                                </button>
                              );
                            })}
                          </div>
                          <p className="mt-3.5 text-[11.5px] leading-relaxed tabular-nums text-[var(--plip-ink-muted)]">
                            {translate("已就绪（已整理 {count} 段内容），输入 / 查看常用指令。", { count: ragStats?.totalChunks ?? 0 })}
                          </p>
                        </section>
                      ) : (
                        <div
                          ref={threadContentRef}
                          data-running={activeTab.running ? 'true' : undefined}
                          className="group/thread min-w-0 w-full space-y-5 pb-4"
                        >
                          {renderedMessages}

                          {/* Live Execution Progress & Token Streaming */}
                          {activeTab.running && (
                            <div className={`flex min-w-0 gap-2.5 ${activeTab.liveSteps.length > 0 || activeTab.liveContent ? 'items-start' : 'items-center'}`}>
                              {showMessageAvatars && (
                                <span aria-hidden="true" className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] ${activeTab.liveSteps.length > 0 || activeTab.liveContent ? 'mt-0.5' : ''}`}>
                                  <Bot className="h-4 w-4" />
                                </span>
                              )}
                              <div className="min-w-0 flex-1 space-y-2">
                                {activeTab.liveSteps.length > 0 && (
                                  <AgentExecutionTimeline
                                    messageId="live-run"
                                    steps={activeTab.liveSteps}
                                    active={
                                      activeTab.liveSteps.some((step) => step.status === 'running') ||
                                      !activeTab.liveContent
                                    }
                                    onCollapsed={() => {
                                      if (followLatestRef.current) scrollToBottom(false);
                                    }}
                                  />
                                )}
                                {activeTab.liveContent ? (
                                  <div className="plip-eink-card select-text min-w-0 w-full max-w-full overflow-hidden rounded-xl bg-[var(--plip-card-bg)] px-3.5 py-2.5 text-[13.5px] leading-[1.7] text-[var(--plip-ink)] shadow-[var(--plip-settings-card-shadow)]">
                                    <AgentMessageMarkdown
                                      content={activeTab.liveContent}
                                      onOpenUrl={onOpenWebUrl ? handleOpenWebUrl : undefined}
                                    />
                                    <span
                                      aria-hidden="true"
                                      className="ml-0.5 inline-block h-3.5 w-1.5 translate-y-0.5 rounded-xs bg-[var(--plip-accent)] motion-safe:animate-pulse"
                                    />
                                  </div>
                                ) : (
                                  <div
                                    role="status"
                                    className="flex items-center gap-2 text-xs text-[var(--plip-ink-muted)]"
                                  >
                                    <span>{translate("正在思考")}</span>
                                    <span className="inline-flex gap-1">
                                      <span className="h-1 w-1 rounded-full bg-[var(--plip-accent)] motion-safe:animate-pulse" />
                                      <span className="h-1 w-1 rounded-full bg-[var(--plip-accent)] motion-safe:animate-pulse [animation-delay:200ms]" />
                                      <span className="h-1 w-1 rounded-full bg-[var(--plip-accent)] motion-safe:animate-pulse [animation-delay:400ms]" />
                                    </span>
                                  </div>
                                )}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                    </div>
                    {!followLatest && messages.length > 0 && (
                      <div className="pointer-events-none absolute inset-x-0 bottom-3 z-10 flex justify-center">
                        <button
                          type="button"
                          onMouseDown={(event) => {
                            if (document.activeElement === composerRef.current) event.preventDefault();
                          }}
                          onClick={() => scrollToBottom(true)}
                          className="plip-eink-card plip-nav-hit relative pointer-events-auto inline-flex h-7 cursor-pointer items-center gap-1 rounded-[var(--plip-control-radius-md)] bg-[var(--plip-surface)] px-3 text-[11.5px] font-medium text-[var(--plip-ink)] shadow-[var(--plip-toolbar-shadow)] hover:text-[var(--plip-accent)]"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                          <span>{hasUnreadBelow ? translate("查看新消息") : translate("回到底部")}</span>
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Pending High-Risk Tool Approval Card (visible even while activeTab.running) */}
                  {activePendingApproval && (
                    <div className="mb-1.5 shrink-0">
                      <AgentApprovalCard
                        request={activePendingApproval.request}
                        queuedCount={activeApprovalQueueCount}
                        onApprove={() => approvalController.approve(activePendingApproval.request.ticketId)}
                        onApproveForSession={() =>
                          approvalController.approve(activePendingApproval.request.ticketId, {
                            allowForSession: true,
                          })
                        }
                        onDeny={() => approvalController.deny(activePendingApproval.request.ticketId)}
                      />
                    </div>
                  )}

                  {/* Pending Structured Clarification Card (visible even while activeTab.running) */}
                  {activePendingAskUser && (
                    <div className="mb-1.5 shrink-0">
                      <AgentAskUserCard
                        request={activePendingAskUser.request}
                        queuedCount={activeAskUserQueueCount}
                        onSubmit={(payload) => {
                          askUserBridge.submit(activePendingAskUser.request.requestId, {
                            selectedOptionIds: payload.selectedOptionIds,
                            customText: payload.customText,
                          });
                        }}
                        onCancel={() => askUserBridge.cancel(activePendingAskUser.request.requestId)}
                      />
                    </div>
                  )}

                  {/* Resumable Checkpoint Banner (non-private interrupted runs only) */}
                  {!activeTab.running && activeRecoverableCheckpoint && (
                    <div className="mb-1.5 shrink-0">
                      <AgentCheckpointResumeBanner
                        checkpoint={activeRecoverableCheckpoint}
                        onResume={() => handleResumeCheckpoint(activeRecoverableCheckpoint)}
                        onDismiss={() => handleDismissCheckpoint(activeRecoverableCheckpoint)}
                      />
                    </div>
                  )}

                  {/* ==================== Power Composer (UniApp-personal .agent-compose) ==================== */}
                  <form
                    onSubmit={handleSubmit}
                    data-keyboard-composer={embedded ? 'embedded' : compactWindow ? 'compact' : 'floating'}
                    className={`plip-agent-composer-row relative z-10 shrink-0 space-y-1.5 pt-1 ${
                      embedded
                        ? 'pb-[max(12px,calc(var(--plip-mobile-nav-height,var(--plip-bottom-chrome-height,0px))+12px),var(--plip-composer-bottom-inset,var(--plip-safe-bottom)))]'
                        : compactWindow
                        ? 'plip-safe-bottom pb-1'
                        : 'pb-1'
                    }`}
                  >
                    {/* Pending Follow-Up Queue */}
                    {activeTab.pendingQueue.length > 0 && (
                      <div className="plip-eink-card rounded-xl bg-[var(--plip-card-bg)] px-2.5 py-1.5 text-[11.5px] shadow-[var(--plip-elev-card)]">
                        <div className="mb-1 text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                          {translate("待处理消息 ·")} {activeTab.pendingQueue.length}
                        </div>
                        <ul className="space-y-1">
                          {activeTab.pendingQueue.map((item, idx) => (
                            <li key={item.id} className="flex items-center gap-2">
                              <span className="shrink-0 font-medium text-[var(--plip-accent)]">
                                {item.mode === 'steer' ? translate("引导") : translate("排队 {value1}", { value1: idx + 1 })}
                              </span>
                              <span className="min-w-0 flex-1 truncate text-[var(--plip-ink-soft)]">
                                {item.content}
                              </span>
                              <button
                                type="button"
                                aria-label={translate("移除")}
                                onClick={() =>
                                  updateTab(activeTab.key, (t) => ({
                                    ...t,
                                    pendingQueue: t.pendingQueue.filter((q) => q.id !== item.id),
                                  }))
                                }
                                className="plip-close-button plip-close-clear grid shrink-0 place-items-center hover:text-[var(--plip-danger)] cursor-pointer"
                              >
                                <X aria-hidden="true" />
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {/* Slash Command Floating Menu (/指令) */}
                    <PopoverPresence>{showCommands && (
                      <div
                        ref={commandMenuRef}
                        role="listbox"
                        aria-label={translate("快捷指令")}
                        className="plip-menu absolute bottom-[calc(100%+6px)] left-0 right-0 z-20 max-h-[200px] overflow-y-auto overscroll-contain"
                      >
                        <div className="flex shrink-0 items-center justify-between px-2 py-1 text-[11px] text-[var(--plip-ink-muted)]">
                          <span>{translate("快捷指令")}</span>
                          <span className="hidden sm:inline">{translate("↑↓ 选择 · Enter 填入")}</span>
                        </div>
                        {filteredCommands.length === 0 ? (
                          <p className="shrink-0 px-2 py-2 text-[11px] text-[var(--plip-ink-muted)]">
                            {translate("没有匹配的指令，按 Esc 返回输入。")}
                          </p>
                        ) : (
                          filteredCommands.map((cmd, idx) => {
                            const Icon = cmd.icon;
                            const active = idx === commandIndex;
                            return (
                              <button
                                key={cmd.key}
                                type="button"
                                role="option"
                                aria-selected={active}
                                data-active={active ? 'true' : undefined}
                                onMouseDown={keepComposerFocus}
                                onPointerEnter={() => setCommandIndex(idx)}
                                onClick={() => insertCommand(idx)}
                                className="plip-menu-item shrink-0"
                              >
                                <Icon className="h-3.5 w-3.5 shrink-0" />
                                <span className="flex-1 break-words">{cmd.label}</span>
                                <kbd className="font-mono text-[11px] opacity-70">/{cmd.key}</kbd>
                              </button>
                            );
                          })
                        )}
                      </div>
                    )}</PopoverPresence>

                    {/* Main Compose Box */}
                    <div className="plip-chat-input @container/composer group/composer rounded-2xl bg-[var(--plip-card-bg)] px-3 py-2.5">
                      {/* Context Scope Reference Chips */}
                      {!shortWindow && (
                        <div className={`${contextOpen ? 'mb-2.5' : 'mb-2'} flex flex-wrap items-center gap-1.5`}>
                          <button
                            ref={contextTriggerRef}
                            type="button"
                            aria-pressed={scopeBookId !== 'none'}
                            onClick={() => {
                              setScopeQuery('');
                              setContextOpen((v) => {
                                const next = !v;
                                if (next) {
                                  setMobileToolsOpen(false);
                                  if (showCommands) {
                                    setCommandsOpen(false);
                                    setDismissedSlash(activeTab.draft);
                                  }
                                }
                                return next;
                              });
                            }}
                            aria-expanded={contextOpen}
                            className="plip-chip plip-press-control plip-nav-hit relative max-w-full"
                          >
                            <BookOpen className="h-3.5 w-3.5 shrink-0" />
                            <span className="min-w-0 truncate tabular-nums">
                              {scopeBook
                                ? `《${scopeBook.title}》`
                                : scopeBookId === 'none'
                                ? translate("不检索书库")
                                : translate("书库按需 ({length}本)", { length: visibleBooks.length })}
                            </span>
                            <span className="plip-collapse-chev !text-current" aria-hidden="true">
                              <ChevronDown className="h-3 w-3" />
                            </span>
                          </button>

                          {attachedQuote && (
                            <Badge tone="warning" size="sm" className="max-w-[220px]">
                              <span className="min-w-0 truncate">{translate("引用：“{quote}”", { quote: attachedQuote })}</span>
                              <button
                                type="button"
                                aria-label={translate("移除")}
                                onClick={() => setAttachedQuote(null)}
                                className="plip-close-button plip-close-clear -mr-1 grid shrink-0 place-items-center text-current hover:bg-black/5 dark:hover:bg-white/10 hover:text-[var(--plip-danger)] cursor-pointer"
                              >
                                <X aria-hidden="true" />
                              </button>
                            </Badge>
                          )}
                        </div>
                      )}

                      {/* Expandable Scope Picker */}
                      <PopoverPresence>{contextOpen && (
                        <div
                          ref={contextPickerRef}
                          className="mb-2.5 space-y-1.5 rounded-xl bg-[var(--plip-surface-muted)] p-2"
                        >
                          <label className="relative flex items-center gap-2 rounded-full bg-[var(--plip-surface)] px-3 py-1.5 shadow-[var(--plip-elev-ctrl)] transition focus-within:shadow-[var(--plip-elev-focus)]">
                            <Search className="h-3.5 w-3.5 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                            <input
                              type="search"
                              value={scopeQuery}
                              onChange={(event) => setScopeQuery(event.target.value)}
                              placeholder={translate("搜书名、作者…")}
                              className="min-w-0 flex-1 appearance-none bg-transparent text-xs text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)] [&::-webkit-search-cancel-button]:appearance-none"
                            />
                            {scopeQuery && (
                              <button
                                type="button"
                                onClick={() => setScopeQuery('')}
                                aria-label={translate("清空搜索")}
                                className="plip-close-button plip-close-clear -mr-1 grid shrink-0 place-items-center cursor-pointer"
                              >
                                <X aria-hidden="true" />
                              </button>
                            )}
                          </label>
                          <div className="flex max-h-52 flex-col gap-0.5 overflow-y-auto overscroll-contain">
                            <button
                              type="button"
                              aria-selected={scopeBookId === 'none'}
                              onClick={() => {
                                setScopeBookId('none');
                                setScopeQuery('');
                                setContextOpen(false);
                              }}
                              className={`plip-menu-item ${scopeBookId === 'none' ? 'bg-[var(--plip-accent-soft)]' : ''}`}
                            >
                              <span className="min-w-0 flex-1 break-words">{translate("不检索书库（通用/联网）")}</span>
                              <span className="plip-menu-slot" aria-hidden="true">
                                {scopeBookId === 'none' ? <Check className="size-3.5" /> : null}
                              </span>
                            </button>
                            <button
                              type="button"
                              aria-selected={scopeBookId === 'all'}
                              onClick={() => {
                                setScopeBookId('all');
                                setScopeQuery('');
                                setContextOpen(false);
                              }}
                              className={`plip-menu-item ${scopeBookId === 'all' ? 'bg-[var(--plip-accent-soft)]' : ''}`}
                            >
                              <span className="min-w-0 flex-1 break-words">{translate("全部书库（按需检索）")}</span>
                              <span className="plip-menu-slot" aria-hidden="true">
                                {scopeBookId === 'all' ? <Check className="size-3.5" /> : null}
                              </span>
                            </button>
                            {scopeQuery.trim() && scopeMatches.length === 0 && (
                              <p className="px-3 py-2 text-xs text-[var(--plip-ink-muted)]">{translate("没有找到匹配的书籍")}</p>
                            )}
                            {scopeMatches.map((book) => {
                              const selected = scopeBookId === book.id;
                              return (
                                <button
                                  key={book.id}
                                  type="button"
                                  aria-selected={selected}
                                  onClick={() => {
                                    setScopeBookId(book.id);
                                    setScopeQuery('');
                                    setContextOpen(false);
                                  }}
                                  className={`plip-menu-item ${selected ? 'bg-[var(--plip-accent-soft)]' : ''}`}
                                >
                                  <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                                    {book.title}
                                    {book.author ? <span className="ml-1.5 text-[var(--plip-ink-muted)]">{book.author}</span> : null}
                                  </span>
                                  <span className="plip-menu-slot" aria-hidden="true">
                                    {selected ? <Check className="size-3.5" /> : null}
                                  </span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}</PopoverPresence>

                      {/* Attached Image Preview */}
                      {attachedImage && (
                        <div className="plip-eink-card mb-1.5 flex items-center gap-2 rounded-xl bg-[var(--plip-card-bg)] p-1.5 shadow-[var(--plip-settings-card-shadow)]">
                          <img
                            src={attachedImage}
                            alt={translate("附带图片")}
                            className="h-12 w-12 shrink-0 rounded-md shadow-[var(--plip-elev-ctrl)] object-cover"
                          />
                          <div className="min-w-0 flex-1 text-[11.5px] text-[var(--plip-ink-soft)]">
                            <p className="break-words font-medium text-[var(--plip-ink)]">{translate("已附带图片")}</p>
                            <p className="break-words text-[11px] text-[var(--plip-ink-muted)]">{translate("将随本轮提问发送给视觉模型解读")}</p>
                          </div>
                          <button
                            type="button"
                            onClick={() => setAttachedImage(null)}
                            aria-label={translate("移除图片")}
                            className="plip-close-button plip-close-clear grid shrink-0 cursor-pointer place-items-center"
                          >
                            <X aria-hidden="true" />
                          </button>
                        </div>
                      )}

                      {/* Editing Original Message Banner */}
                      {activeTab.editingMessageId && (
                        <div className="mb-1.5 flex items-center justify-between gap-2 rounded-lg bg-[var(--plip-accent-soft-solid)] px-2.5 py-1 text-[11.5px] text-[var(--plip-accent)]">
                          <span className="flex min-w-0 flex-1 items-center gap-1">
                            <Pencil className="h-3 w-3 shrink-0" aria-hidden="true" />
                            <span className="truncate">{translate("正在编辑原问题，发送后替换这轮对话")}</span>
                          </span>
                          <button
                            type="button"
                            onClick={handleCancelEdit}
                            className="plip-nav-hit relative inline-flex h-6.5 shrink-0 cursor-pointer items-center justify-center gap-1 whitespace-nowrap rounded-[var(--plip-control-radius-sm)] px-2 font-medium leading-none hover:bg-[var(--plip-surface)] focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)]"
                          >
                            <X className="size-3.5 shrink-0" aria-hidden="true" />
                            <span>{translate("取消")}</span>
                          </button>
                        </div>
                      )}

                      {/* Textarea */}
                      <textarea
                        ref={composerRef}
                        onMouseDown={(event) => {
                          if (!inTauri || !isIosDevice() || event.button !== 0 || document.activeElement === event.currentTarget) return;
                          // Claim the initial focus with WebKit's no-scroll option. Later taps can place the caret normally.
                          event.preventDefault();
                          event.currentTarget.focus({ preventScroll: true });
                        }}
                        value={activeTab.draft}
                        onChange={(e) => {
                          const val = e.target.value;
                          updateTab(activeTab.key, (t) => ({ ...t, draft: val }));
                          setCommandIndex(0);
                          setDismissedSlash(null);
                        }}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing) return;
                          if (showCommands && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                            e.preventDefault();
                            const count = filteredCommands.length;
                            if (count > 0) {
                              setCommandIndex((i) =>
                                e.key === 'ArrowDown' ? (i + 1) % count : (i - 1 + count) % count
                              );
                            }
                            return;
                          }
                          if (showCommands && e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            insertCommand(commandIndex);
                            return;
                          }
                          if (composeExpanded) {
                            if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                              e.preventDefault();
                              handleSubmit();
                            }
                            return;
                          }
                          if (e.key === 'Enter' && !e.shiftKey) {
                            e.preventDefault();
                            handleSubmit();
                          }
                        }}
                        onPaste={(event) => {
                          const items = Array.from(event.clipboardData?.items ?? []);
                          const imageItem = items.find((item) => item.type.startsWith('image/'));
                          if (!imageItem) return;
                          const file = imageItem.getAsFile();
                          if (!file) return;
                          event.preventDefault();
                          void fileToJpegDataUrl(file)
                            .then((url) => setAttachedImage(url))
                            .catch(() => onToast(translate("读取图片失败")));
                        }}
                        rows={composeExpanded ? 5 : 1}
                        enterKeyHint="send"
                        aria-label={translate("向 AI输入任务")}
                        placeholder={
                          activeTab.editingMessageId
                            ? translate("修改原问题后发送，将替换这一轮对话…")
                            : translate("输入你的阅读任务，或用 / 选择快捷指令…")
                        }
                        className="plip-agent-composer-input min-h-[26px] sm:min-h-[42px] w-full resize-none bg-transparent text-[16px] sm:text-[15px] page-desktop:text-[13px] leading-[1.6] text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)]"
                      />

                      {/* Composer Tools & Submit Row (container-query adaptive: never wraps labels vertically) */}
                      <div className="mt-1.5 flex min-w-0 items-center justify-between gap-2">
                        <input
                          ref={imageInputRef}
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(event) => {
                            const file = event.target.files?.[0];
                            event.target.value = '';
                            if (!file) return;
                            void fileToJpegDataUrl(file)
                              .then((url) => setAttachedImage(url))
                              .catch(() => onToast(translate("读取图片失败")));
                          }}
                        />

                        {/* Compact composer (< 480px container: phones, narrow desktop, split pane): + tools menu + Web toggle */}
                        <div className="relative flex shrink-0 items-center gap-1.5 @[480px]/composer:hidden">
                          <button
                            ref={mobileToolsTriggerRef}
                            type="button"
                            onMouseDown={keepComposerFocus}
                            onClick={() => {
                              setMobileToolsOpen((open) => {
                                const next = !open;
                                if (next) {
                                  setContextOpen(false);
                                  if (showCommands) {
                                    setCommandsOpen(false);
                                    setDismissedSlash(activeTab.draft);
                                  }
                                }
                                return next;
                              });
                            }}
                            aria-label={translate("更多工具")}
                            aria-expanded={mobileToolsOpen}
                            aria-haspopup="menu"
                            className={`plip-nav-hit relative inline-flex size-8 shrink-0 items-center justify-center rounded-full transition cursor-pointer ${
                              mobileToolsOpen
                                ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)]'
                                : 'bg-[var(--plip-composer-control-bg)] text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                            }`}
                          >
                            <Plus className={`size-4 transition-transform duration-150 ${mobileToolsOpen ? 'rotate-45' : ''}`} />
                          </button>

                          <PopoverPresence>
                            {mobileToolsOpen && (
                              <div
                                ref={mobileToolsMenuRef}
                                role="menu"
                                aria-label={translate("更多工具")}
                                style={{ '--plip-popover-origin': '16px 100%', '--plip-popover-offset': '6px' } as React.CSSProperties}
                                className="plip-menu absolute bottom-[calc(100%+8px)] left-0 z-30 min-w-[144px]"
                              >
                                <button
                                  type="button"
                                  role="menuitem"
                                  onMouseDown={keepComposerFocus}
                                  onClick={() => {
                                    setMobileToolsOpen(false);
                                    setContextOpen(false);
                                    setCommandsOpen(true);
                                    setDismissedSlash(null);
                                    setCommandIndex(0);
                                  }}
                                  className="plip-menu-item"
                                >
                                  <span className="plip-menu-slot" aria-hidden="true">
                                    <SquareTerminal className="size-3.5 shrink-0" />
                                  </span>
                                  <span className="whitespace-nowrap">{translate("指令")}</span>
                                </button>
                                <button
                                  type="button"
                                  role="menuitem"
                                  onClick={() => {
                                    setMobileToolsOpen(false);
                                    imageInputRef.current?.click();
                                  }}
                                  className="plip-menu-item"
                                >
                                  <span className="plip-menu-slot" aria-hidden="true">
                                    <ImagePlus className="size-3.5 shrink-0" />
                                  </span>
                                  <span className="whitespace-nowrap">{translate("识图")}</span>
                                </button>
                              </div>
                            )}
                          </PopoverPresence>

                          <button
                            type="button"
                            disabled={isPrivateContext}
                            aria-pressed={effectiveWebSearch}
                            onClick={toggleWebSearch}
                            aria-label={
                              isPrivateContext
                                ? translate("私密书籍已禁用联网搜索")
                                : effectiveWebSearch
                                ? translate("关闭联网搜索")
                                : translate("开启联网搜索")
                            }
                            className={`plip-nav-hit relative inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-[var(--plip-control-radius-md)] px-2.5 text-[12px] transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${
                              effectiveWebSearch
                                ? 'bg-[var(--plip-accent-soft-solid)] font-medium text-[var(--plip-accent)]'
                                : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                            }`}
                          >
                            <Globe className="size-4 shrink-0" />
                            <span>{translate("联网")}</span>
                          </button>
                        </div>

                        {/* Spacious composer (>= 480px container): full single-line toolbar */}
                        <div className="hidden shrink-0 items-center gap-1 @[480px]/composer:flex">
                          <button
                            ref={commandTriggerRef}
                            type="button"
                            onMouseDown={keepComposerFocus}
                            onClick={() => {
                              if (showCommands) {
                                setCommandsOpen(false);
                                setDismissedSlash(activeTab.draft);
                              } else {
                                setMobileToolsOpen(false);
                                setContextOpen(false);
                                setCommandsOpen(true);
                                setDismissedSlash(null);
                              }
                              setCommandIndex(0);
                            }}
                            aria-label={translate("快捷指令")}
                            aria-expanded={showCommands}
                            className="plip-nav-hit plip-control-sm relative inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[var(--plip-control-radius-md)] text-[var(--plip-ink-soft)] transition-colors hover:text-[var(--plip-ink)] cursor-pointer"
                          >
                            <SquareTerminal className="size-4 shrink-0" />
                            <span>{translate("指令")}</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => imageInputRef.current?.click()}
                            aria-label={translate("添加图片")}
                            title={translate("添加图片或粘贴截图解读")}
                            className="plip-nav-hit plip-control-sm relative inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[var(--plip-control-radius-md)] text-[var(--plip-ink-soft)] transition-colors hover:text-[var(--plip-ink)] cursor-pointer"
                          >
                            <ImagePlus className="size-4 shrink-0" />
                            <span>{translate("识图")}</span>
                          </button>

                          <button
                            type="button"
                            disabled={isPrivateContext}
                            aria-pressed={effectiveWebSearch}
                            onClick={toggleWebSearch}
                            aria-label={
                              isPrivateContext
                                ? translate("私密书籍已禁用联网搜索")
                                : effectiveWebSearch
                                ? translate("关闭联网搜索")
                                : translate("开启联网搜索")
                            }
                            title={
                              isPrivateContext
                                ? translate("私密书籍已禁用联网搜索")
                                : effectiveWebSearch
                                ? translate("已开启联网搜索与网页读取，点击关闭")
                                : translate("开启联网搜索与网页读取")
                            }
                            className={`plip-nav-hit plip-control-sm relative inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[var(--plip-control-radius-md)] transition disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${
                              effectiveWebSearch
                                ? 'bg-[var(--plip-accent-soft-solid)] font-medium text-[var(--plip-accent)]'
                                : 'text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                            }`}
                          >
                            <Globe className="size-4 shrink-0" />
                            <span>{translate("联网")}</span>
                          </button>

                          {!compactWindow && (
                            <button
                              type="button"
                              onClick={() => setComposeExpanded((v) => !v)}
                              aria-label={composeExpanded ? translate("收起输入框") : translate("展开输入框")}
                              title={composeExpanded ? translate("收起输入框") : translate("展开输入框")}
                              className="plip-control-icon-sm hidden shrink-0 items-center justify-center rounded-full text-[var(--plip-ink-soft)] transition-colors hover:text-[var(--plip-ink)] cursor-pointer @[520px]/composer:flex"
                            >
                              {composeExpanded ? (
                                <Minimize2 className="size-4 shrink-0" />
                              ) : (
                                <Maximize2 className="size-4 shrink-0" />
                              )}
                            </button>
                          )}
                        </div>

                        <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-1.5">
                          {/* Steer vs Queue Segmented Radio: on compact containers only surface while actively running */}
                          {!activeTab.editingMessageId && (
                            <div
                              role="radiogroup"
                              aria-label={translate("执行中的消息模式")}
                              data-size="sm"
                              className={`plip-segmented shrink-0 ${activeTab.running ? 'flex' : 'hidden @[480px]/composer:flex'} items-center`}
                            >
                              <button
                                type="button"
                                role="radio"
                                aria-checked={sendMode === 'steer'}
                                onClick={() => setSendMode('steer')}
                                title={translate("执行中立即补充引导当前任务")}
                                className="plip-segmented-item plip-press-control plip-nav-hit relative shrink-0"
                              >
                                <span>{translate("引导")}</span>
                              </button>
                              <button
                                type="button"
                                role="radio"
                                aria-checked={sendMode === 'queue'}
                                onClick={() => setSendMode('queue')}
                                title={translate("当前任务完成后按顺序排队执行")}
                                className="plip-segmented-item plip-press-control plip-nav-hit relative shrink-0"
                              >
                                <span>{translate("排队")}</span>
                              </button>
                            </div>
                          )}

                          {activeTab.running && (
                            <button
                              type="button"
                              onClick={() => abortControllersRef.current.get(activeTab.key)?.abort()}
                              aria-label={translate("停止回复")}
                              className="plip-nav-hit relative inline-flex size-8 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full bg-[var(--plip-accent-soft-solid)] text-[12px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft-solid-hover)] transition cursor-pointer @[560px]/composer:size-auto @[560px]/composer:h-[var(--plip-control-h-sm)] @[560px]/composer:px-3"
                            >
                              <Square className="h-3 w-3 shrink-0 fill-current" />
                              <span className="hidden @[560px]/composer:inline">{translate("停止")}</span>
                            </button>
                          )}

                          <button
                            type="submit"
                            disabled={!activeTab.draft.trim()}
                            aria-label={translate("发送消息")}
                            className="plip-press-control plip-nav-hit relative inline-flex size-8 shrink-0 items-center justify-center gap-1 whitespace-nowrap rounded-full text-[12px] font-medium transition enabled:cursor-pointer enabled:bg-[var(--plip-accent)] enabled:text-[var(--plip-on-accent)] enabled:shadow-[0_2px_8px_-2px_color-mix(in_srgb,var(--plip-accent)_38%,transparent),0_1px_2px_rgba(15,23,43,0.08)] enabled:hover:bg-[var(--plip-accent-hover)] disabled:cursor-not-allowed disabled:bg-[var(--plip-accent-soft-solid)] disabled:text-[var(--plip-accent)]/75 @[480px]/composer:size-auto @[480px]/composer:h-[var(--plip-control-h-sm)] @[480px]/composer:px-3"
                          >
                            <Send className="size-3.5 shrink-0" />
                            <span className="hidden @[480px]/composer:inline">
                              {activeTab.editingMessageId
                                ? translate("重新发送")
                                : activeTab.running
                                ? sendMode === 'queue'
                                  ? translate("排队发送")
                                  : translate("发送引导")
                                : translate("发送")}
                            </span>
                          </button>
                        </div>
                      </div>
                    </div>
                  </form>
                </>
            </div>
        </div>
      </div>

      {/* ==================== 8-Edge / Corner Window Resize Handles (Desktop Floating Only) ==================== */}
      {!embedded && !compactWindow &&
        RESIZE_EDGES.map((edge) => {
          const posClass =
            edge === 'n'
              ? 'top-0 left-3 right-3 h-1.5 cursor-ns-resize'
              : edge === 's'
              ? 'bottom-0 left-3 right-3 h-1.5 cursor-ns-resize'
              : edge === 'e'
              ? 'right-0 top-3 bottom-3 w-1.5 cursor-ew-resize'
              : edge === 'w'
              ? 'left-0 top-3 bottom-3 w-1.5 cursor-ew-resize'
              : edge === 'ne'
              ? 'top-0 right-0 h-3.5 w-3.5 cursor-nesw-resize'
              : edge === 'nw'
              ? 'top-0 left-0 h-3.5 w-3.5 cursor-nwse-resize'
              : edge === 'sw'
              ? 'bottom-0 left-0 h-3.5 w-3.5 cursor-nesw-resize'
              : 'bottom-0 right-0 h-3.5 w-3.5 cursor-nwse-resize';
          return (
            <span
              key={edge}
              aria-label={edge === 'se' ? translate("拖动调整 AI 对话框大小") : undefined}
              onPointerDown={(e) => startResize(e, edge)}
              className={`absolute z-30 touch-none select-none ${posClass}`}
            />
          );
        })}
    </section>
  );
  return (
    <>
      {embeddedHost ? createPortal(panel, embeddedHost) : <PopoverPresence>{panel}</PopoverPresence>}
      {historyDrawer}
    </>
  );
});
