import { PopoverPresence } from '../common/MotionPresence';
import { isIosDevice } from '../../lib/iosKeyboard';
import { missingChatField } from '../../lib/ai/modelSettings';
import { formatDate, useLocale, translate } from '../../lib/i18n';
import { createPortal } from 'react-dom';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUpRight,
  BookOpen,
  BookmarkPlus,
  Bot,
  Check,
  ChevronRight,
  CircleAlert,
  Database,
  ExternalLink,
  FileText,
  Headphones,
  History,
  Layers,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Square,
  SquareTerminal,
  Trash2,
  Wand2,
  X,
} from '../icons/IconfontIcons';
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
} from '../../types/book';
import type { AudioCommandResult, SleepTimerOption } from '../../hooks/useAudiobook';
import {
  deriveConversationTitle,
  loadAgentConversations,
  saveAgentConversations,
  type AgentConversationRecord,
} from '../../lib/ai/agentConversations';
import {
  buildVectorEmbeddingsForLibrary,
  getRagIndexStats,
  hybridRagSearch,
  indexAllBooksForRag,
  indexBookForRag,
  isEmbeddingConfigured,
  resolveCitationSource,
} from '../../lib/ai/ragService';
import {
  clearAgentWindowBounds,
  readAgentWindowBounds,
  resizeAgentWindow,
  writeAgentWindowBounds,
  type AgentWindowBounds,
  type AgentWindowEdge,
} from '../../lib/ai/windowGeometry';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { saveAnnotation } from '../../lib/storage/db';
import { uid } from '../../lib/utils';
import { AgentConversationMessage } from './AgentConversationMessage';
import { AgentExecutionTimeline } from './AgentExecutionTimeline';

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
  onOpenAiSettings: () => void;
  onUpdateReaderSettings: (patch: Partial<ReaderSettings>) => void;
  onOpenBook: (book: BookMeta, chapterIndex?: number, blockIndex?: number, textOffset?: number) => void;
  onStartListening: (book: BookMeta, chapterIndex?: number) => Promise<AudioCommandResult>;
  onToggleAudioPlay: () => Promise<AudioCommandResult>;
  onSetAudioRate: (rate: number) => void;
  onSetEdgeVoice: (voiceId: string) => void;
  onSetSleepTimer: (minutes: SleepTimerOption) => void;
  onAnnotationsMutated: () => Promise<void>;
  onToast: (msg: string) => void;
}

interface OpenTab {
  key: string;
  conversationId: string | null;
  draft: string;
  unread: boolean;
  running: boolean;
  liveSteps: AgentToolStep[];
  pendingQueue: Array<{ id: string; content: string; mode: 'steer' | 'queue' }>;
  editingMessageId: string | null;
  previousDraft: string;
}

const TAB_LIMIT = 8;
const RESIZE_EDGES: AgentWindowEdge[] = ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw'];

function formatShortBookTitle(raw: string, max = 14): string {
  const base = raw.replace(/\s*[（(][^）)]*[）)]?\s*$/, '').trim() || raw.trim();
  return base.length > max ? `${base.slice(0, max).trimEnd()}…` : base;
}

function createEmptyTab(): OpenTab {
  return {
    key: uid('atab'),
    conversationId: null,
    draft: '',
    unread: false,
    running: false,
    liveSteps: [],
    pendingQueue: [],
    editingMessageId: null,
    previousDraft: '',
  };
}

function formatHistoryTime(ts: number): string {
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

export function PlipAgentDrawer({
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
  onStartListening,
  onToggleAudioPlay,
  onSetAudioRate,
  onSetEdgeVoice,
  onSetSleepTimer,
  onAnnotationsMutated,
  onToast,
}: PlipAgentDrawerProps) {
  const inTauri = isTauriApp();
  const locale = useLocale();
  const visibleBooks = useMemo(() => books.filter((b) => !b.isPrivate), [books]);
  const bookMap = useMemo(() => new Map(books.map((b) => [b.id, b])), [books]);
  const chatReady = !missingChatField(aiSettings);
  const vectorReady = isEmbeddingConfigured(aiSettings);

  // Viewport & floating window geometry (matching UniApp-personal window-geometry.ts)
  const [viewport, setViewport] = useState(() => ({
    width: typeof window !== 'undefined' ? window.innerWidth : 1240,
    height: typeof window !== 'undefined' ? window.innerHeight : 820,
  }));
  const [expanded, setExpanded] = useState(false);
  const [windowBounds, setWindowBounds] = useState<AgentWindowBounds | null>(() =>
    readAgentWindowBounds()
  );

  useEffect(() => {
    const onResize = () => setViewport({ width: window.innerWidth, height: window.innerHeight });
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const embedded = Boolean(embeddedHost);
  const compactWindow =
    !embedded && (viewport.width <= 760 || (viewport.width <= 1024 && viewport.height <= 480));
  const shortWindow = viewport.height < 520;

  const computedStyle = useMemo<React.CSSProperties>(() => {
    if (compactWindow) {
      return {
        left: 0,
        top: 'var(--plip-agent-compact-top, var(--plip-keyboard-offset-top, 0px))',
        width: `${viewport.width}px`,
        height: `var(--plip-keyboard-layout-height, ${viewport.height}px)`,
      };
    }
    const defaultW = Math.min(expanded ? 940 : 620, viewport.width - 32);
    const defaultH = Math.min(740, viewport.height - 76);
    const raw: AgentWindowBounds = windowBounds ?? {
      left: viewport.width - defaultW - 20,
      top: Math.max(inTauri ? 38 : 16, viewport.height - defaultH - 20),
      width: defaultW,
      height: defaultH,
    };
    const safe = resizeAgentWindow(raw, { x: 0, y: 0 }, 'se', viewport);
    const safeTop = inTauri ? Math.max(36, safe.top) : safe.top;
    const safeHeight = Math.min(safe.height, Math.max(360, viewport.height - safeTop - 8));
    return {
      left: `${safe.left}px`,
      top: `${safeTop}px`,
      width: `${safe.width}px`,
      height: `${safeHeight}px`,
    };
  }, [compactWindow, expanded, inTauri, viewport, windowBounds]);

  // Multi-tab conversations state (matching UniApp-personal conversation-tabs.ts)
  const [conversations, setConversations] = useState<AgentConversationRecord[]>([]);
  const [tabs, setTabs] = useState<OpenTab[]>(() => [createEmptyTab()]);
  const [activeTabKey, setActiveTabKey] = useState<string>(() => tabs[0].key);
  const [scopeBookId, setScopeBookId] = useState<string | 'all'>('all');
  const [attachedQuote, setAttachedQuote] = useState<string | null>(null);

  // Sub-views & panel toggles inside the drawer
  const [panelView, setPanelView] = useState<'chat' | 'history' | 'rag'>('chat');
  const [contextOpen, setContextOpen] = useState(false);
  const [composeExpanded, setComposeExpanded] = useState(false);
  const [commandsOpen, setCommandsOpen] = useState(false);
  const [commandIndex, setCommandIndex] = useState(0);
  const [dismissedSlash, setDismissedSlash] = useState<string | null>(null);
  const [sendMode, setSendMode] = useState<'steer' | 'queue'>('steer');
  const [historyQuery, setHistoryQuery] = useState('');
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState('');
  const [errorBanner, setErrorBanner] = useState('');
  const [followLatest, setFollowLatest] = useState(true);
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false);

  // RAG knowledge base state
  const [ragStats, setRagStats] = useState<RagIndexStats | null>(null);
  const [indexing, setIndexing] = useState(false);
  const [embeddingBusy, setEmbeddingBusy] = useState(false);
  const [embedProgress, setEmbedProgress] = useState<{ done: number; total: number } | null>(null);
  const [ragQuery, setRagQuery] = useState('');
  const [ragResults, setRagResults] = useState<RagSearchResult[]>([]);
  const [ragSearching, setRagSearching] = useState(false);

  const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
  const scrollWrapRef = useRef<HTMLDivElement>(null);
  const lastChatMessageRef = useRef<{ conversationId: string | null; messageId?: string } | null>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const windowRef = useRef<HTMLElement>(null);
  const feedbackTimerRef = useRef<number | null>(null);
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;
  const activeTabKeyRef = useRef(activeTabKey);
  activeTabKeyRef.current = activeTabKey;
  const consumedLaunchSeqRef = useRef<number>(-1);

  const activeTab = useMemo(
    () => tabs.find((t) => t.key === activeTabKey) ?? tabs[0],
    [tabs, activeTabKey]
  );

  const activeConversation = useMemo(
    () =>
      activeTab.conversationId
        ? conversations.find((c) => c.id === activeTab.conversationId) ?? null
        : null,
    [activeTab.conversationId, conversations]
  );

  const messages = activeConversation?.messages ?? [];
  const conversationId = activeConversation?.id ?? null;
  const newestMessageId = messages.at(-1)?.id;

  const showFeedback = useCallback((msg: string) => {
    setFeedback(msg);
    if (feedbackTimerRef.current) window.clearTimeout(feedbackTimerRef.current);
    feedbackTimerRef.current = window.setTimeout(() => setFeedback(''), 2500);
  }, []);

  // Restore persisted conversations when the drawer mounts.
  useEffect(() => {
    let active = true;
    loadAgentConversations().then((loaded) => {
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
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    let active = true;
    getRagIndexStats().then(stats => { if (active) setRagStats(stats); }).catch(() => {});
    return () => { active = false; };
  }, [open, books.length]);

  const readerBookId = pageContext.area === 'reader' ? pageContext.book?.id : undefined;
  useEffect(() => {
    setScopeBookId(readerBookId ?? 'all');
  }, [readerBookId]);

  const scrollToBottom = useCallback((force = false) => {
    if (force) {
      setFollowLatest(true);
      setHasUnreadBelow(false);
    }
    requestAnimationFrame(() => {
      const el = scrollWrapRef.current;
      if (!el) return;
      if (force || followLatest) {
        el.scrollTop = el.scrollHeight;
      }
    });
  }, [followLatest]);

  useEffect(() => {
    if (!open || panelView !== 'chat') return;

    const previous = lastChatMessageRef.current;
    lastChatMessageRef.current = { conversationId, messageId: newestMessageId };
    if (previous?.conversationId !== conversationId) {
      setHasUnreadBelow(false);
    } else if (!followLatest && newestMessageId && newestMessageId !== previous.messageId) {
      setHasUnreadBelow(true);
    }

    if (followLatest) scrollToBottom(false);
  }, [conversationId, newestMessageId, messages.length, activeTab.liveSteps.length, open, panelView, followLatest, scrollToBottom]);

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
      options?: { replaceFromUserMsgId?: string; retryAssistantMsgId?: string; scopeBookId?: string; quoteOverride?: string | null }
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
      const effectivePrompt = quoteToInclude
        ? translate("【选中原著片段】“{quoteToInclude}”\n\n{trimmed}", { quoteToInclude, trimmed })
        : trimmed;

      const currentTab = tabs.find((t) => t.key === tabKey);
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
        ? { id: uid('ag_u'), role: 'user', content: effectivePrompt, createdAt: now }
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
      setErrorBanner('');

      updateTab(tabKey, (t) => ({
        ...t,
        conversationId: convId,
        draft: options?.replaceFromUserMsgId ? '' : t.draft === promptText ? '' : t.draft,
        running: true,
        liveSteps: [],
        editingMessageId: null,
        previousDraft: '',
      }));

      const controller = new AbortController();
      abortControllersRef.current.set(tabKey, controller);

      let latestSteps: AgentToolStep[] = [];
      try {
        const { runReadingAgent } = await import('../../lib/ai/agentEngine');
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
            scopeBookId: options?.scopeBookId ?? scopeBookId,
            onOpenBook,
            onStartListening,
            onToggleAudioPlay,
            onSetAudioRate,
            onSetEdgeVoice,
            onSetSleepTimer,
            onUpdateReaderSettings,
            onAnnotationsMutated,
          },
          onStepsChange: (st) => {
            latestSteps = st;
            updateTab(tabKey, (t) => ({ ...t, liveSteps: st }));
          },
          signal: controller.signal,
        });

        const assistantMsg: AgentMessage = {
          id: uid('ag_a'),
          role: 'assistant',
          content: result.content,
          steps: result.steps,
          citations: result.citations,
          actionsTaken: result.actionsTaken,
          createdAt: Date.now(),
        };
        upsertConversation([...messagesBeforeRun, assistantMsg]);
        getRagIndexStats().then(setRagStats).catch(() => {});
      } catch (err) {
        if (!controller.signal.aborted && (err as Error).name !== 'AbortError') {
          const errMsg: AgentMessage = {
            id: uid('ag_err'),
            role: 'assistant',
            content: translate("**执行受阻**：{message}\n\n请前往「我的 → 设置 → AI 设置」检查模型与向量配置。", { message: (err as Error).message }),
            steps: latestSteps,
            createdAt: Date.now(),
          };
          upsertConversation([...messagesBeforeRun, errMsg]);
        }
      } finally {
        abortControllersRef.current.delete(tabKey);
        updateTab(tabKey, t => ({
          ...t, running: false, liveSteps: [], unread: activeTabKeyRef.current !== tabKey || t.unread,
        }));
      }
    },
    [
      aiSettings,
      chatReady,
      onOpenAiSettings,
      annotations,
      attachedQuote,
      books,
      dailyStats,
      onAnnotationsMutated,
      onOpenBook,
      onSetAudioRate,
      onSetEdgeVoice,
      onSetSleepTimer,
      onStartListening,
      onToggleAudioPlay,
      onUpdateReaderSettings,
      persistConversations,
      readerSettings,
      scopeBookId,
      tabs,
      updateTab,
    ]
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
    setPanelView('chat');
    if (launchPayload.quote) setAttachedQuote(launchPayload.quote);
    if (launchPayload.prompt) {
      if (launchPayload.autoSend && !activeTab.running) {
        void executeTurnForTab(activeTab.key, launchPayload.prompt, {
          quoteOverride: launchPayload.quote ?? null, scopeBookId: launchPayload.bookId,
        });
      } else {
        updateTab(activeTab.key, (t) => ({ ...t, draft: launchPayload.prompt ?? '' }));
      }
    }
    onConsumeLaunch?.(launchPayload.seq);
  }, [activeTab.key, activeTab.running, executeTurnForTab, launchPayload, onConsumeLaunch, open, updateTab]);

  // ==================== Tab Management (up to 8 tabs) ====================
  const handleNewTab = () => {
    if (tabs.length >= TAB_LIMIT) {
      setErrorBanner(translate("最多同时打开 {TAB_LIMIT} 个对话标签，请先关闭一个标签（历史记录会保留）", { TAB_LIMIT }));
      return;
    }
    const fresh = createEmptyTab();
    setTabs((prev) => [...prev, fresh]);
    setActiveTabKey(fresh.key);
    setPanelView('chat');
    setErrorBanner('');
    requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
  };

  const handleActivateTab = (key: string) => {
    setActiveTabKey(key);
    setPanelView('chat');
    updateTab(key, (t) => ({ ...t, unread: false }));
  };

  const handleCloseTab = (key: string) => {
    abortControllersRef.current.get(key)?.abort();
    abortControllersRef.current.delete(key);
    setTabs((prev) => {
      if (prev.length === 1) {
        const fresh = createEmptyTab();
        setActiveTabKey(fresh.key);
        return [fresh];
      }
      const idx = prev.findIndex((t) => t.key === key);
      const next = prev.filter((t) => t.key !== key);
      if (activeTabKey === key) {
        const replacement = next[Math.min(idx, next.length - 1)];
        setActiveTabKey(replacement.key);
      }
      return next;
    });
  };

  const handleOpenHistoryConversation = (convId: string) => {
    const existingTab = tabs.find((t) => t.conversationId === convId);
    if (existingTab) {
      handleActivateTab(existingTab.key);
      return;
    }
    if (!activeTab.conversationId && !activeTab.draft.trim() && !activeTab.running) {
      updateTab(activeTab.key, (t) => ({ ...t, conversationId: convId, unread: false }));
      setPanelView('chat');
      return;
    }
    if (tabs.length >= TAB_LIMIT) {
      setErrorBanner(translate("最多同时打开 {TAB_LIMIT} 个对话标签，请先关闭一个标签", { TAB_LIMIT }));
      return;
    }
    const newTab = { ...createEmptyTab(), conversationId: convId };
    setTabs((prev) => [...prev, newTab]);
    setActiveTabKey(newTab.key);
    setPanelView('chat');
  };

  const handleDeleteConversation = (convId: string) => {
    persistConversations(conversations.filter((c) => c.id !== convId));
    const openMatch = tabs.find((t) => t.conversationId === convId);
    if (openMatch) handleCloseTab(openMatch.key);
    setConfirmDeleteId(null);
    showFeedback(translate("对话已删除"));
  };

  // ==================== Slash Commands (exact UniApp-personal UX!) ====================
  const slashCommands = useMemo(() => {
    const bookName = pageContext.book?.title ?? visibleBooks[0]?.title ?? translate("当前书籍");
    const shortTitle = formatShortBookTitle(bookName, 14);
    return [
      {
        key: translate("查书"),
        label: translate("RAG 全书库精准溯源"),
        icon: Search,
        prompt: translate("帮我在《{shortTitle}》中检索关于核心原理与实践方法的原著论述，并给出精准出处。", { shortTitle }),
      },
      {
        key: translate("总结"),
        label: translate("精读总结当前章节"),
        icon: FileText,
        prompt: translate("精读《{shortTitle}》当前章节原文，提炼结构脉络与核心观点。", { shortTitle }),
      },
      {
        key: translate("笔记"),
        label: translate("提炼原著并写入笔记"),
        icon: BookmarkPlus,
        prompt: translate("帮我从《{shortTitle}》检索最核心的养生或方法论原句，总结要点并直接写入我的读书笔记。", { shortTitle }),
      },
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
        key: translate("自测"),
        label: translate("原著 RAG 自测出题"),
        icon: Wand2,
        prompt: translate("根据《{shortTitle}》原著切片帮我出 3 道深度自测题，并附上原著参考依据。", { shortTitle }),
      },
      {
        key: translate("排版"),
        label: translate("一句话调字号与护眼色"),
        icon: Sparkles,
        prompt: translate("把字号调到 21px 并换成暖纸背景。"),
      },
      {
        key: translate("知识库"),
        label: translate("打开书库知识索引"),
        icon: Database,
        prompt: '__OPEN_RAG__',
      },
    ];
  }, [locale, pageContext.book?.title, visibleBooks]);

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

  const insertCommand = (idx: number) => {
    const cmd = filteredCommands[idx];
    if (!cmd) return;
    setCommandsOpen(false);
    setCommandIndex(0);
    if (cmd.prompt === '__OPEN_RAG__') {
      updateTab(activeTab.key, (t) => ({ ...t, draft: '' }));
      setPanelView('rag');
      return;
    }
    const existing = slashQuery === null ? activeTab.draft.trim() : '';
    const nextDraft = existing ? `${existing}\n${cmd.prompt}` : cmd.prompt;
    updateTab(activeTab.key, (t) => ({ ...t, draft: nextDraft }));
    requestAnimationFrame(() => composerRef.current?.focus({ preventScroll: true }));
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
      // Follow-up steer/queue while Agent is busy (exact UniApp-personal pattern!)
      if (sendMode === 'steer') {
        abortControllersRef.current.get(activeTab.key)?.abort();
        updateTab(activeTab.key, (t) => ({
          ...t,
          draft: '',
          pendingQueue: [{ id: uid('pq'), content: text, mode: 'steer' }, ...t.pendingQueue],
        }));
        showFeedback(translate("已发送引导，正在调整当前任务"));
      } else {
        updateTab(activeTab.key, (t) => ({
          ...t,
          draft: '',
          pendingQueue: [...t.pendingQueue, { id: uid('pq'), content: text, mode: 'queue' }],
        }));
        showFeedback(translate("已加入待处理队列"));
      }
      return;
    }

    if (activeTab.editingMessageId) {
      const editId = activeTab.editingMessageId;
      void executeTurnForTab(activeTab.key, text, { replaceFromUserMsgId: editId });
      showFeedback(translate("消息已更新并重新处理"));
      return;
    }

    setFollowLatest(true);
    setHasUnreadBelow(false);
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
    void executeTurnForTab(activeTab.key, prevUser.content, {
      retryAssistantMsgId: assistantMsgId,
      quoteOverride: null,
    });
  };

  // ==================== Window Drag & 8-Edge Resize (UniApp-personal) ====================
  const dragRef = useRef<{
    x: number;
    y: number;
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  const startDrag = (e: React.PointerEvent) => {
    if (compactWindow || e.button !== 0) return;
    if ((e.target as HTMLElement).closest('button,a,input,textarea')) return;
    const rect = windowRef.current?.getBoundingClientRect();
    if (!rect) return;
    dragRef.current = {
      x: e.clientX,
      y: e.clientY,
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };
    const onMove = (ev: PointerEvent) => {
      const d = dragRef.current;
      if (!d) return;
      const minTop = inTauri ? 36 : 8;
      const next: AgentWindowBounds = {
        left: Math.round(
          Math.max(8, Math.min(window.innerWidth - d.width - 8, d.left + ev.clientX - d.x))
        ),
        top: Math.round(
          Math.max(minTop, Math.min(window.innerHeight - d.height - 8, d.top + ev.clientY - d.y))
        ),
        width: Math.round(d.width),
        height: Math.round(d.height),
      };
      setWindowBounds(next);
      writeAgentWindowBounds(next);
    };
    const onUp = () => {
      dragRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    e.preventDefault();
  };

  const startResize = (e: React.PointerEvent, edge: AgentWindowEdge) => {
    if (compactWindow || e.button !== 0) return;
    const rect = windowRef.current?.getBoundingClientRect();
    if (!rect) return;
    const startBounds: AgentWindowBounds = {
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
    };
    const startX = e.clientX;
    const startY = e.clientY;
    const onMove = (ev: PointerEvent) => {
      const next = resizeAgentWindow(
        startBounds,
        { x: ev.clientX - startX, y: ev.clientY - startY },
        edge,
        { width: window.innerWidth, height: window.innerHeight }
      );
      if (inTauri && next.top < 36) {
        next.height = Math.max(360, next.height - (36 - next.top));
        next.top = 36;
      }
      setWindowBounds(next);
      writeAgentWindowBounds(next);
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    e.stopPropagation();
    e.preventDefault();
  };

  const handleToggleExpand = () => {
    setExpanded((v) => !v);
    setWindowBounds(null);
    clearAgentWindowBounds();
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
          text: translate("RAG 溯源《{shortTitle}》核心论述", { shortTitle }),
          prompt: translate("帮我在《{shortTitle}》中检索与当前章节相关的核心原著论述并列出出处", { shortTitle }),
        },
        {
          icon: BookmarkPlus,
          text: translate("提炼本章要点并写入我的笔记"),
          prompt: translate("精读《{shortTitle}》当前章节，提炼最值得记住的一句原著并写入我的读书笔记", { shortTitle }),
        },
        {
          icon: Wand2,
          text: translate("基于当前阅读内容出 3 道自测题"),
          prompt: translate("根据《{shortTitle}》原著切片帮我出 3 道自测题并附原著依据", { shortTitle }),
        },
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
  }, [locale, pageContext.area, pageContext.book, visibleBooks]);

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
            content: hit.matchMode === 'excerpt' ? translate("章节原文") : translate("通过 RAG 知识库检索收藏（相关度 {value1}%）", { value1: Math.round(hit.score * 100) }),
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
      showFeedback(translate("已存为读书笔记"));
      onToast(translate("已将《{bookTitle}》原文片段存为读书笔记", { bookTitle: hit.bookTitle }));
    } catch (err) {
      onToast(err instanceof Error ? err.message : translate("操作失败，请稍后重试。"));
    }
  };

  const handleRebuildAllIndex = async () => {
    setIndexing(true);
    try {
      const stats = await indexAllBooksForRag(false);
      setRagStats(stats);
      showFeedback(translate("已重建 {totalChunks} 个语义切片", { totalChunks: stats.totalChunks }));
    } catch (err) {
      setErrorBanner(translate("重建索引失败：{message}", { message: (err as Error).message }));
    } finally {
      setIndexing(false);
    }
  };

  const handleReindexOneBook = async (bookId: string, title: string) => {
    setIndexing(true);
    try {
      const chunks = await indexBookForRag(bookId);
      setRagStats(await getRagIndexStats());
      showFeedback(translate("《{title}》已重建 {chunks} 个切片", { title, chunks }));
    } catch (err) {
      setErrorBanner(translate("索引失败：{message}", { message: (err as Error).message }));
    } finally {
      setIndexing(false);
    }
  };

  const handleBuildVectors = async (bookId?: string) => {
    if (!vectorReady) {
      onOpenAiSettings();
      return;
    }
    setEmbeddingBusy(true);
    setEmbedProgress({ done: 0, total: ragStats?.totalChunks ?? 1 });
    try {
      const res = await buildVectorEmbeddingsForLibrary({
        aiSettings,
        bookId,
        onProgress: (done, total) => setEmbedProgress({ done, total }),
      });
      setRagStats(res.stats);
      showFeedback(translate("向量化完成：新增 {embeddedCount} 个向量", { embeddedCount: res.embeddedCount }));
    } catch (err) {
      setErrorBanner(translate("向量化失败：{message}", { message: (err as Error).message }));
    } finally {
      setEmbeddingBusy(false);
      setEmbedProgress(null);
    }
  };

  const handleRunRagPlayground = async () => {
    const q = ragQuery.trim();
    if (!q) return;
    setRagSearching(true);
    try {
      const filterIds =
        visibleBooks.filter(b => scopeBookId === 'all' || b.id === scopeBookId).map(b => b.id);
      const hits = await hybridRagSearch(q, {
        bookIds: filterIds,
        topK: 8,
        aiSettings,
      });
      setRagResults(hits);
    } catch (err) {
      setErrorBanner(translate("RAG 检索出错：{message}", { message: (err as Error).message }));
    } finally {
      setRagSearching(false);
    }
  };

  const scopeBook = scopeBookId !== 'all' ? bookMap.get(scopeBookId) : null;
  const vectorPct =
    ragStats && ragStats.totalChunks > 0
      ? Math.round((ragStats.totalVectors / ragStats.totalChunks) * 100)
      : 0;

  const panel = open && (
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
          } else if (contextOpen) {
            setContextOpen(false);
          } else if (panelView !== 'chat') {
            setPanelView('chat');
          } else if (!embedded) {
            onClose();
          }
        }
      }}
      className={
        embedded
          ? 'relative flex h-full w-full min-w-0 flex-col overflow-hidden bg-[var(--plip-surface)] text-[var(--plip-ink)] select-text'
          : `fixed z-[65] flex flex-col overflow-hidden bg-[var(--plip-surface)]/96 backdrop-blur-2xl text-[var(--plip-ink)] select-text ${
              compactWindow
                ? 'plip-agent-compact-window rounded-none border-0 shadow-none'
                : 'rounded-2xl shadow-[0_20px_56px_rgba(15,23,42,0.16),0_4px_14px_rgba(15,23,42,0.06)]'
            }`
      }
    >
      {/* ==================== 1. Header ==================== */}
      <header
        data-tauri-drag-region={embedded ? '' : undefined}
        onPointerDown={embedded ? undefined : startDrag}
        className={`flex shrink-0 items-center gap-2 border-[var(--plip-border)] select-none ${embedded ? 'page-desktop:border-b' : 'border-b'} ${
          embedded
            ? 'plip-page-gutter pt-2.5 pb-2.5 @[520px]/page:pt-3.5 @[520px]/page:pb-3'
            : compactWindow
            ? inTauri
              ? 'px-3.5 sm:px-5 pt-[max(12px,calc(env(safe-area-inset-top,0px)+6px))] pointer-fine:pt-9 pb-2.5'
              : 'px-3.5 sm:px-5 pt-[max(10px,calc(env(safe-area-inset-top,0px)+6px))] pb-2.5'
            : 'px-3.5 sm:px-5 py-3 cursor-grab active:cursor-grabbing'
        }`}
      >
        <div className="flex min-w-0 items-center gap-2">
          {!embedded && <Bot className="h-5 w-5 shrink-0 text-[var(--plip-accent)]" />}
          <h2
            className={
              embedded
                ? 'text-[20px] @[640px]/page:text-[18.5px] font-bold tracking-tight truncate'
                : 'text-[15px] font-semibold tracking-tight truncate'
            }
          >
            {embedded && <span className="page-desktop:hidden">AI</span>}
            <span className={embedded ? 'hidden page-desktop:inline' : undefined}>{translate("AI")}</span>
          </h2>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setPanelView((v) => (v === 'history' ? 'chat' : 'history'))}
            aria-label={translate("历史对话")}
            aria-expanded={panelView === 'history'}
            className={`flex h-8 items-center gap-1.5 rounded-lg px-2 text-xs transition cursor-pointer ${
              panelView === 'history'
                ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] font-medium'
                : 'text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)]'
            }`}
          >
            <History className="size-5 shrink-0 sm:size-4" aria-hidden="true" />
            <span className="hidden sm:inline">{translate("历史记录")}</span>
          </button>

          <button
            type="button"
            onClick={handleNewTab}
            aria-label={translate("新对话")}
            className="flex h-8 items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)]/70 px-2.5 text-xs font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent)] hover:text-white cursor-pointer"
          >
            <Plus className="size-4" />
            <span>{translate("新对话")}</span>
          </button>

          {!embedded && !compactWindow && (
            <button
              type="button"
              onClick={handleToggleExpand}
              aria-label={expanded ? translate("收起宽屏对话") : translate("展开宽屏对话")}
              title={expanded ? translate("收起宽屏") : translate("宽屏展开")}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
            >
              {expanded ? <Minimize2 className="h-4 w-4" /> : <Maximize2 className="h-4 w-4" />}
            </button>
          )}

          {!embedded && (
            <button
              type="button"
              onClick={onClose}
              aria-label={translate("收起 AI 对话框")}
              title={translate("收起对话框 (Esc)")}
              className="flex h-8 w-8 items-center justify-center rounded-lg text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] cursor-pointer"
            >
              <X className="h-4.5 w-4.5" />
            </button>
          )}
        </div>
      </header>

      {/* ==================== 2. Multi-Tab Conversation Strip (auto-appears when 2+ tabs or active chat) ==================== */}
      {!shortWindow && (tabs.length > 1 || Boolean(activeTab.conversationId)) && (
        <div
          role="tablist"
          aria-label={translate("已打开的 AI 对话")}
          className="flex shrink-0 items-stretch gap-1 overflow-x-auto border-b border-[var(--plip-border)] bg-[var(--plip-surface-muted)]/75 px-3 pt-1.5 select-none"
        >
          {tabs.map((tab, idx) => {
            const conv = tab.conversationId
              ? conversations.find((c) => c.id === tab.conversationId)
              : null;
            const title = conv?.title || translate("新对话");
            const isActive = tab.key === activeTab.key;
            return (
              <div
                key={tab.key}
                className={`flex shrink-0 items-center min-w-[86px] max-w-[180px] rounded-t-lg transition ${
                  isActive
                    ? 'bg-[var(--plip-surface)] text-[var(--plip-accent)] font-medium'
                    : 'text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  title={title}
                  onClick={() => handleActivateTab(tab.key)}
                  onKeyDown={(e) => {
                    if (e.key === 'ArrowRight') {
                      e.preventDefault();
                      handleActivateTab(tabs[(idx + 1) % tabs.length].key);
                    } else if (e.key === 'ArrowLeft') {
                      e.preventDefault();
                      handleActivateTab(tabs[(idx - 1 + tabs.length) % tabs.length].key);
                    }
                  }}
                  className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pl-2.5 pr-1 text-[11.5px] cursor-pointer"
                >
                  {tab.running ? (
                    <span
                      role="status"
                      aria-label={translate("正在执行")}
                      className="h-2.5 w-2.5 shrink-0 rounded-full border-2 border-[var(--plip-border-strong)] border-t-[var(--plip-accent)] animate-spin"
                    />
                  ) : (
                    <MessageSquare className="h-3 w-3 shrink-0 opacity-75" />
                  )}
                  <span className="truncate">{title}</span>
                  {tab.unread && (
                    <span
                      aria-label={translate("有新消息")}
                      className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--plip-accent)]"
                    />
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => handleCloseTab(tab.key)}
                  aria-label={translate("关闭对话标签 {title}", { title })}
                  title={translate("关闭标签（保留历史记录）")}
                  className="mr-1 rounded p-1 text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* ==================== 3. Main Body ==================== */}
      <div
        className={`plip-agent-body flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden pt-3 pb-3.5 ${
          embedded ? 'plip-page-gutter w-full' : 'px-4 sm:px-5'
        }`}
      >
        {/* Live Context Bar (UniApp-personal .agent-context) */}
        {!shortWindow && (
          <div className="flex shrink-0 items-center gap-2 rounded-xl bg-[var(--plip-surface-muted)]/75 px-2.5 py-1.5 text-[11.5px] select-none">
            <div className="flex min-w-0 flex-1 items-center gap-1.5 text-[var(--plip-ink-soft)]">
              <FileText className="h-3.5 w-3.5 shrink-0 text-[var(--plip-accent)]" />
              <span className="truncate" title={pageContext.label}>
                {pageContext.label}
              </span>
            </div>

            <button
              type="button"
              onClick={onOpenAiSettings}
              aria-haspopup="dialog"
              title={translate("AI 设置")}
              className="max-w-[150px] shrink-0 cursor-pointer truncate rounded-md px-1.5 py-1 text-[11px] text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]"
            >
              {chatReady ? aiSettings.model : translate("配置对话模型")}
            </button>

            <button
              type="button"
              onClick={() => setPanelView((v) => (v === 'rag' ? 'chat' : 'rag'))}
              aria-label={translate("切换 RAG 知识库")}
              className={`flex shrink-0 items-center gap-1 rounded-md px-2 py-0.5 text-[11px] font-medium transition cursor-pointer ${
                panelView === 'rag'
                  ? 'bg-[var(--plip-accent)] text-white'
                  : 'text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]'
              }`}
            >
              <Database className="h-3 w-3" />
              <span>{translate("知识库")}</span>
            </button>

            {!compactWindow && (
              <button
                type="button"
                onClick={onClose}
                aria-label={translate("收起 AI 查看当前页面")}
                className="hidden sm:flex shrink-0 items-center gap-0.5 text-[11px] text-[var(--plip-ink-muted)] hover:text-[var(--plip-accent)] cursor-pointer"
              >
                <span>{translate("当前页面")}</span>
                <ArrowUpRight className="h-3 w-3" />
              </button>
            )}
          </div>
        )}

        {/* Error Banner */}
        {errorBanner && (
          <div
            role="alert"
            className="flex shrink-0 items-center gap-2 rounded-lg bg-red-500/10 px-3 py-2 text-xs text-red-600 dark:text-red-400"
          >
            <CircleAlert className="h-4 w-4 shrink-0" />
            <span className="flex-1 min-w-0 break-words">{errorBanner}</span>
            <button
              type="button"
              onClick={() => setErrorBanner('')}
              className="rounded p-0.5 hover:bg-red-500/15 cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {/* ==================== PANEL A: GROUPED HISTORY VIEW ==================== */}
        {panelView === 'history' ? (
          <section
            aria-label={translate("历史对话列表")}
            className="plip-motion-page flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden"
          >
            <div className="flex items-center justify-between text-xs">
              <button
                type="button"
                onClick={() => setPanelView('chat')}
                className="flex items-center gap-1 font-medium text-[var(--plip-accent)] hover:underline cursor-pointer"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>{translate("返回对话")}</span>
              </button>
              <span className="text-[11px] text-[var(--plip-ink-muted)]">
                {translate("共 {count} 个对话", { count: conversations.length })}
              </span>
            </div>

            <div className="relative shrink-0">
              <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-[var(--plip-ink-muted)]" />
              <input
                value={historyQuery}
                onChange={(e) => setHistoryQuery(e.target.value)}
                placeholder={translate("搜索对话标题…")}
                aria-label={translate("搜索历史对话")}
                className="h-8.5 w-full rounded-lg bg-[var(--plip-surface-muted)] pl-8.5 pr-3 text-xs outline-none focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)]"
              />
            </div>

            <div className="flex-1 overflow-y-auto space-y-3 pr-0.5">
              {historyGroups.length === 0 ? (
                <div className="py-16 text-center text-xs text-[var(--plip-ink-muted)]">
                  {historyQuery ? translate("没有匹配的历史对话") : translate("还没有历史对话记录")}
                </div>
              ) : (
                historyGroups.map((group) => (
                  <div key={group.title}>
                    <h3 className="mb-1.5 px-2 text-[11px] font-medium text-[var(--plip-ink-muted)]">
                      {group.title}
                    </h3>
                    <ul className="space-y-1">
                      {group.items.map((item) => {
                        const isCurrent = item.id === activeTab.conversationId;
                        return (
                          <li
                            key={item.id}
                            className={`flex items-center rounded-lg transition ${
                              isCurrent
                                ? 'bg-[var(--plip-accent-soft)]'
                                : 'hover:bg-[var(--plip-surface-hover)]'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => handleOpenHistoryConversation(item.id)}
                              className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left cursor-pointer"
                            >
                              <MessageSquare
                                className={`h-4 w-4 shrink-0 ${
                                  isCurrent ? 'text-[var(--plip-accent)]' : 'text-[var(--plip-ink-muted)]'
                                }`}
                              />
                              <span className="min-w-0 flex-1">
                                <strong
                                  className={`block truncate text-[12.5px] font-medium ${
                                    isCurrent ? 'text-[var(--plip-accent)]' : 'text-[var(--plip-ink)]'
                                  }`}
                                >
                                  {item.title || translate("新对话")}
                                </strong>
                                <small className="text-[10.5px] text-[var(--plip-ink-muted)]">
                                  {formatHistoryTime(item.updatedAt)} · {translate("{count} 条消息", { count: item.messages.length })}
                                </small>
                              </span>
                              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--plip-ink-muted)]" />
                            </button>

                            {confirmDeleteId === item.id ? (
                              <div className="flex items-center gap-1 pr-2 text-[11px]">
                                <button
                                  type="button"
                                  onClick={() => handleDeleteConversation(item.id)}
                                  className="rounded bg-red-500 px-2 py-0.5 text-white cursor-pointer"
                                >
                                  {translate("删除")}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteId(null)}
                                  className="rounded px-1.5 py-0.5 text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface)] cursor-pointer"
                                >
                                  {translate("取消")}
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => setConfirmDeleteId(item.id)}
                                aria-label={translate("删除对话 {title}", { title: item.title })}
                                className="mr-1.5 rounded p-1.5 text-[var(--plip-ink-muted)] hover:bg-red-500/10 hover:text-red-500 cursor-pointer"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))
              )}
            </div>
          </section>
        ) : panelView === 'rag' ? (
          /* ==================== PANEL B: INLINE LANGCHAIN RAG KNOWLEDGE BASE ==================== */
          <section
            aria-label={translate("RAG 知识库与召回测试")}
            className="plip-motion-page flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto pr-0.5 text-xs"
          >
            <div className="flex items-center justify-between">
              <button
                type="button"
                onClick={() => setPanelView('chat')}
                className="flex items-center gap-1 font-medium text-[var(--plip-accent)] hover:underline cursor-pointer"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>{translate("返回对话")}</span>
              </button>
              <span className="text-[11px] text-[var(--plip-ink-muted)]">
                {translate("书库知识索引")}
              </span>
            </div>

            {/* 4 Metrics */}
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
              <div className="rounded-xl bg-[var(--plip-surface-muted)]/70 p-2.5">
                <div className="text-[10.5px] text-[var(--plip-ink-muted)]">{translate("已建索引")}</div>
                <div className="mt-0.5 text-base font-bold">
                  {translate("{indexed}/{total} 本", { indexed: ragStats?.indexedBooks ?? 0, total: ragStats?.totalBooks ?? visibleBooks.length })}
                </div>
              </div>
              <div className="rounded-xl bg-[var(--plip-surface-muted)]/70 p-2.5">
                <div className="text-[10.5px] text-[var(--plip-ink-muted)]">{translate("语义切片")}</div>
                <div className="mt-0.5 text-base font-bold text-[var(--plip-accent)]">
                  {ragStats?.totalChunks ?? 0}
                </div>
              </div>
              <div className="rounded-xl bg-[var(--plip-surface-muted)]/70 p-2.5">
                <div className="text-[10.5px] text-[var(--plip-ink-muted)]">{translate("向量覆盖")}</div>
                <div className="mt-0.5 text-base font-bold text-emerald-500">{vectorPct}%</div>
              </div>
              <div className="rounded-xl bg-[var(--plip-surface-muted)]/70 p-2.5">
                <div className="text-[10.5px] text-[var(--plip-ink-muted)]">{translate("召回模式")}</div>
                <div className="mt-1 truncate text-[11.5px] font-semibold">
                  {vectorReady && (ragStats?.totalVectors ?? 0) > 0 ? translate("语义混合") : translate("本地精准")}
                </div>
              </div>
            </div>

            {/* Actions */}
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleRebuildAllIndex}
                disabled={indexing}
                className="flex items-center gap-1 rounded-lg bg-[var(--plip-paper)] px-3 py-1.5 font-medium hover:text-[var(--plip-accent)] disabled:opacity-50 cursor-pointer"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${indexing ? 'animate-spin' : ''}`} />
                <span>{indexing ? translate("重建中…") : translate("重建全库切片")}</span>
              </button>
              <button
                type="button"
                onClick={() => handleBuildVectors()}
                disabled={embeddingBusy}
                className="flex items-center gap-1 rounded-lg bg-[var(--plip-accent)] px-3 py-1.5 font-medium text-white hover:bg-[var(--plip-accent-hover)] disabled:opacity-50 cursor-pointer"
              >
                {embeddingBusy ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Database className="size-4" />
                )}
                <span>
                  {embeddingBusy && embedProgress
                    ? translate("向量化 {done}/{total}", { done: embedProgress.done, total: embedProgress.total })
                    : vectorReady
                    ? translate("生成/补全向量")
                    : translate("配置向量 Embedding")}
                </span>
              </button>
            </div>

            {/* Live Retriever Playground */}
            <div className="rounded-xl bg-[var(--plip-paper)] p-3 space-y-2.5">
              <div className="font-semibold text-[var(--plip-ink)]">
                {translate("知识库即时召回测试")}
              </div>
              <div className="flex gap-1.5">
                <input
                  value={ragQuery}
                  onChange={(e) => setRagQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') handleRunRagPlayground();
                  }}
                  aria-label={translate("RAG 知识库检索输入框")}
                  placeholder={translate("输入书中的概念、关键词（如：阴阳失调、养生）…")}
                  className="flex-1 rounded-lg bg-[var(--plip-surface)] px-3 py-1.5 text-xs outline-none focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)]"
                />
                <button
                  type="button"
                  onClick={handleRunRagPlayground}
                  disabled={ragSearching || !ragQuery.trim()}
                  className="shrink-0 rounded-lg bg-[var(--plip-accent)] px-3.5 py-1.5 font-semibold text-white hover:bg-[var(--plip-accent-hover)] disabled:opacity-45 cursor-pointer"
                >
                  {ragSearching ? translate("检索中…") : translate("召回")}
                </button>
              </div>

              {ragResults.length > 0 && (
                <div className="space-y-2 pt-1">
                  {ragResults.map((hit, i) => {
                    const targetBook = bookMap.get(hit.bookId);
                    return (
                      <div
                        key={hit.chunkId}
                        className="rounded-lg bg-[var(--plip-surface)] p-2.5 space-y-1.5"
                      >
                        <div className="flex items-center justify-between gap-2 text-[11px]">
                          <span className="truncate font-semibold text-[var(--plip-accent)]">
                            #{i + 1} 《{hit.bookTitle}》· {hit.chapterTitle}
                          </span>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <span className="rounded bg-[var(--plip-accent-soft)] px-1.5 py-0.5 text-[10px] font-semibold text-[var(--plip-accent)]">
                              {Math.round(hit.score * 100)}%
                            </span>
                            {targetBook && !targetBook.isPrivate && (
                              <button
                                type="button"
                                onClick={() =>
                                  handleOpenCitation(hit)
                                }
                                className="flex items-center gap-0.5 text-[var(--plip-accent)] hover:underline cursor-pointer"
                              >
                                <ExternalLink className="h-3 w-3" />
                                <span>{translate("直达原文")}</span>
                              </button>
                            )}
                          </div>
                        </div>
                        <p className="line-clamp-3 text-[11.5px] leading-relaxed text-[var(--plip-ink-soft)]">
                          {hit.snippet}
                        </p>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Book Index Rows */}
            {ragStats && ragStats.books.length > 0 && (
              <div className="rounded-xl bg-[var(--plip-paper)] p-3 space-y-2">
                <div className="font-semibold text-[var(--plip-ink)]">{translate("书籍索引明细")}</div>
                <div className="divide-y divide-[var(--plip-border)]">
                  {ragStats.books.map((b) => (
                    <div
                      key={b.bookId}
                      className="flex items-center justify-between gap-2 py-2 text-[11.5px]"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="truncate font-medium">《{b.bookTitle}》</div>
                        <div className="text-[10.5px] text-[var(--plip-ink-muted)]">
                          {translate("{chunks} 切片 · {vectors} 向量", { chunks: b.chunkCount, vectors: b.vectorCount })}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => handleReindexOneBook(b.bookId, b.bookTitle)}
                        disabled={indexing}
                        className="shrink-0 rounded-md px-2 py-0.5 text-[11px] hover:text-[var(--plip-accent)] cursor-pointer"
                      >
                        {translate("重建")}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </section>
        ) : (
          /* ==================== PANEL C: CONVERSATION & POWER COMPOSER ==================== */
          <>
            <div className="relative flex min-h-0 flex-1 flex-col">
              <div
                ref={scrollWrapRef}
                onScroll={() => {
                  const el = scrollWrapRef.current;
                  if (!el) return;
                  const nearBottom = el.scrollHeight - el.clientHeight - el.scrollTop <= 60;
                  setFollowLatest(nearBottom);
                  if (nearBottom) setHasUnreadBelow(false);
                }}
                aria-label={translate("AI 对话记录")}
                className="plip-motion-page flex-1 overflow-y-auto overscroll-y-contain px-0.5 py-2"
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
                    <div className="mb-3.5 flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]">
                      <Bot className="h-6 w-6" />
                    </div>
                    <h3 className="mb-4 text-[18px] font-semibold tracking-tight text-[var(--plip-ink)]">
                      {pageContext.area === 'reader' && pageContext.book
                        ? translate("围绕《{value1}》想探讨什么？", { value1: formatShortBookTitle(pageContext.book.title, 14) })
                        : translate("今天想处理什么阅读任务？")}
                    </h3>
                    <div
                      className={
                        embedded ? 'grid grid-cols-1 sm:grid-cols-2 gap-2.5' : 'space-y-2'
                      }
                    >
                      {welcomeSuggestions.map((sug) => {
                        const Icon = sug.icon;
                        return (
                          <button
                            key={sug.text}
                            type="button"
                            onClick={() => {
                              setFollowLatest(true);
                              void executeTurnForTab(activeTab.key, sug.prompt);
                            }}
                            className="group flex w-full items-center gap-2.5 rounded-xl bg-[var(--plip-paper)] px-3 py-2.5 text-left text-[12.5px] text-[var(--plip-ink)] transition hover:bg-[var(--plip-accent-soft)]/35 cursor-pointer"
                          >
                            <Icon className="h-4 w-4 shrink-0 text-[var(--plip-ink-muted)] group-hover:text-[var(--plip-accent)]" />
                            <span className="flex-1 min-w-0 leading-snug">{sug.text}</span>
                            <ArrowUpRight className="h-3.5 w-3.5 shrink-0 text-[var(--plip-ink-muted)] group-hover:text-[var(--plip-accent)]" />
                          </button>
                        );
                      })}
                    </div>
                    <p className="mt-3.5 text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
                      {translate("已连接本地书库索引（{count} 切片）。输入 / 呼出快捷指令。", { count: ragStats?.totalChunks ?? 0 })}
                    </p>
                  </section>
                ) : (
                  <div className="space-y-5 pb-4">
                    {messages.map((msg) => (
                      <AgentConversationMessage
                        key={msg.id}
                        message={msg}
                        bookMap={bookMap}
                        busy={activeTab.running}
                        isError={msg.id.startsWith('ag_err')}
                        onCopy={async (val) => {
                          try {
                            await navigator.clipboard.writeText(val);
                            showFeedback(translate("内容已复制"));
                          } catch {
                            showFeedback(translate("复制失败"));
                          }
                        }}
                        onBeginEdit={handleBeginEditMessage}
                        onRetryMessage={handleRetryAssistant}
                        onOpenCitation={handleOpenCitation}
                        onSaveCitationAsNote={handleSaveCitationAsNote}
                      />
                    ))}

                    {/* Live Execution Progress */}
                    {activeTab.running && (
                      <div className="flex items-start gap-2.5">
                        <span className="mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]">
                          <Bot className="h-4 w-4" />
                        </span>
                        <div className="min-w-0 flex-1 space-y-2">
                          {activeTab.liveSteps.length > 0 && (
                            <AgentExecutionTimeline
                              messageId="live-run"
                              steps={activeTab.liveSteps}
                              active
                            />
                          )}
                          <div
                            role="status"
                            className="flex items-center gap-2 text-xs text-[var(--plip-ink-muted)]"
                          >
                            <span>{translate("正在规划与调用阅读工具")}</span>
                            <span className="inline-flex gap-1">
                              <span className="h-1 w-1 rounded-full bg-[var(--plip-accent)] animate-pulse" />
                              <span className="h-1 w-1 rounded-full bg-[var(--plip-accent)] animate-pulse [animation-delay:200ms]" />
                              <span className="h-1 w-1 rounded-full bg-[var(--plip-accent)] animate-pulse [animation-delay:400ms]" />
                            </span>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {!followLatest && messages.length > 0 && (
                  <div className="pointer-events-none sticky bottom-2 z-10 flex h-0 items-end justify-center">
                    <button
                      type="button"
                      onMouseDown={(event) => {
                        if (document.activeElement === composerRef.current) event.preventDefault();
                      }}
                      onClick={() => scrollToBottom(true)}
                      className="pointer-events-auto flex min-h-9 cursor-pointer items-center gap-1 rounded-full bg-[var(--plip-surface)] px-3 py-1 text-[11.5px] font-medium text-[var(--plip-ink)] shadow-md hover:text-[var(--plip-accent)] sm:min-h-0"
                    >
                      <ArrowDown className="h-3.5 w-3.5" />
                      <span>{hasUnreadBelow ? translate("查看新消息") : translate("回到底部")}</span>
                    </button>
                  </div>
                )}
              </div>
            </div>

            {/* ==================== Power Composer (UniApp-personal .agent-compose) ==================== */}
            <form
              onSubmit={handleSubmit}
              data-keyboard-composer={embedded ? 'embedded' : compactWindow ? 'compact' : 'floating'}
              className={`relative shrink-0 space-y-1.5 ${
                embedded
                  ? 'pb-[calc(var(--plip-bottom-chrome-height,0px)+12px)] sm:pb-[calc(var(--plip-bottom-chrome-height,0px)+4px)]'
                  : compactWindow
                  ? 'plip-safe-bottom'
                  : ''
              }`}
            >
              {/* Pending Follow-Up Queue */}
              {activeTab.pendingQueue.length > 0 && (
                <div className="rounded-lg bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-[11.5px]">
                  <div className="mb-1 text-[10.5px] text-[var(--plip-ink-muted)]">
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
                          onClick={() =>
                            updateTab(activeTab.key, (t) => ({
                              ...t,
                              pendingQueue: t.pendingQueue.filter((q) => q.id !== item.id),
                            }))
                          }
                          className="rounded p-0.5 text-[var(--plip-ink-muted)] hover:text-red-500 cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Slash Command Floating Menu (/指令) */}
              <PopoverPresence>{showCommands && (
                <div
                  role="listbox"
                  aria-label={translate("快捷指令")}
                  className="absolute bottom-[calc(100%+6px)] left-0 right-0 z-20 max-h-[200px] overflow-y-auto rounded-xl bg-[var(--plip-surface)] p-1.5 shadow-xl"
                >
                  <div className="flex items-center justify-between px-2 py-1 text-[10.5px] text-[var(--plip-ink-muted)]">
                    <span>{translate("快捷指令")}</span>
                    <span className="hidden sm:inline">{translate("↑↓ 选择 · Enter 填入")}</span>
                  </div>
                  {filteredCommands.length === 0 ? (
                    <p className="px-2 py-2 text-[11px] text-[var(--plip-ink-muted)]">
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
                          onPointerEnter={() => setCommandIndex(idx)}
                          onClick={() => insertCommand(idx)}
                          className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition cursor-pointer ${
                            active
                              ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] font-medium'
                              : 'text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)]'
                          }`}
                        >
                          <Icon className="h-3.5 w-3.5 shrink-0" />
                          <span className="flex-1 truncate">{cmd.label}</span>
                          <kbd className="font-mono text-[10px] opacity-70">/{cmd.key}</kbd>
                        </button>
                      );
                    })
                  )}
                </div>
              )}</PopoverPresence>

              {/* Main Compose Box */}
              <div className="plip-chat-input rounded-xl bg-[var(--plip-paper)] px-3 py-2.5">
                {/* Context Scope Reference Chips */}
                {!shortWindow && (
                  <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setContextOpen((v) => !v)}
                      aria-expanded={contextOpen}
                      className="flex max-w-full items-center gap-1 rounded-md bg-[var(--plip-accent-soft)] px-2 py-0.5 text-[11px] font-medium text-[var(--plip-accent)] cursor-pointer"
                    >
                      <BookOpen className="h-3 w-3 shrink-0" />
                      <span className="truncate max-w-[190px]">
                        {scopeBook ? `《${scopeBook.title}》` : translate("全部书库 ({length}本)", { length: visibleBooks.length })}
                      </span>
                      <ChevronRight
                        className={`h-3 w-3 shrink-0 transition-transform ${
                          contextOpen ? 'rotate-90' : ''
                        }`}
                      />
                    </button>

                    {attachedQuote && (
                      <span className="inline-flex max-w-[220px] items-center gap-1 rounded-md bg-amber-500/12 px-2 py-0.5 text-[10.5px] text-amber-700 dark:text-amber-300">
                        <span className="truncate">{translate("引用：“{quote}”", { quote: attachedQuote })}</span>
                        <button
                          type="button"
                          onClick={() => setAttachedQuote(null)}
                          className="shrink-0 hover:text-red-500 cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    )}
                  </div>
                )}

                {/* Expandable Scope Picker */}
                <PopoverPresence>{contextOpen && (
                  <div className="mb-2 rounded-lg bg-[var(--plip-surface-muted)] p-2 text-[11px] space-y-1.5">
                    <div className="text-[var(--plip-ink-muted)]">{translate("选择本轮检索范围：")}</div>
                    <div className="flex flex-wrap gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setScopeBookId('all');
                          setContextOpen(false);
                        }}
                        className={`rounded-md px-2 py-0.5 cursor-pointer ${
                          scopeBookId === 'all'
                            ? 'bg-[var(--plip-accent)] text-white font-medium'
                            : 'bg-[var(--plip-surface)] text-[var(--plip-ink-soft)]'
                        }`}
                      >
                        {translate("全部书库")}
                      </button>
                      {visibleBooks.map((b) => (
                        <button
                          key={b.id}
                          type="button"
                          onClick={() => {
                            setScopeBookId(b.id);
                            setContextOpen(false);
                          }}
                          className={`max-w-[180px] truncate rounded-md px-2 py-0.5 cursor-pointer ${
                            scopeBookId === b.id
                              ? 'bg-[var(--plip-accent)] text-white font-medium'
                              : 'bg-[var(--plip-surface)] text-[var(--plip-ink-soft)]'
                          }`}
                        >
                          《{b.title}》
                        </button>
                      ))}
                    </div>
                  </div>
                )}</PopoverPresence>

                {/* Editing Original Message Banner */}
                {activeTab.editingMessageId && (
                  <div className="mb-1.5 flex items-center justify-between gap-2 rounded-md bg-[var(--plip-accent-soft)]/70 px-2.5 py-1 text-[11.5px] text-[var(--plip-accent)]">
                    <span className="flex items-center gap-1 min-w-0 truncate">
                      <Pencil className="h-3 w-3 shrink-0" />
                      <span className="truncate">{translate("正在编辑原问题，发送后替换这轮对话")}</span>
                    </span>
                    <button
                      type="button"
                      onClick={handleCancelEdit}
                      className="flex shrink-0 items-center gap-0.5 hover:underline cursor-pointer"
                    >
                      <X className="h-3 w-3" />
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
                  rows={composeExpanded ? 5 : 2}
                  aria-label={translate("向 AI输入任务")}
                  placeholder={
                    activeTab.editingMessageId
                      ? translate("修改原问题后发送，将替换这一轮对话…")
                      : translate("输入你的阅读任务，或用 / 选择快捷指令…")
                  }
                  className="w-full resize-none bg-transparent text-[13px] leading-[1.6] text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)]"
                />

                {/* Composer Tools & Submit Row */}
                <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => {
                        if (showCommands) {
                          setCommandsOpen(false);
                          setDismissedSlash(activeTab.draft);
                        } else {
                          setCommandsOpen(true);
                          setDismissedSlash(null);
                        }
                        setCommandIndex(0);
                        composerRef.current?.focus({ preventScroll: true });
                      }}
                      aria-label={translate("快捷指令")}
                      aria-expanded={showCommands}
                      className="flex h-7 items-center gap-1 rounded-md px-2 text-[11.5px] text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
                    >
                      <SquareTerminal className="size-4" />
                      <span className="hidden sm:inline">{translate("指令")}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setPanelView('rag')}
                      aria-label={translate("打开 RAG 知识库")}
                      className="flex h-7 items-center gap-1 rounded-md px-2 text-[11.5px] text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
                    >
                      <Database className="size-4" />
                      <span className="hidden sm:inline">{translate("知识库")}</span>
                    </button>

                    {!compactWindow && (
                      <button
                        type="button"
                        onClick={() => setComposeExpanded((v) => !v)}
                        aria-label={composeExpanded ? translate("收起输入框") : translate("展开输入框")}
                        title={composeExpanded ? translate("收起输入框") : translate("展开输入框")}
                        className="flex h-7 w-7 items-center justify-center rounded-md text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
                      >
                        {composeExpanded ? (
                          <Minimize2 className="size-4" />
                        ) : (
                          <Maximize2 className="size-4" />
                        )}
                      </button>
                    )}
                  </div>

                  <div className="ml-auto flex items-center gap-1.5">
                    {/* Steer vs Queue Segmented Radio (UniApp-personal .agent-send-mode) */}
                    {!activeTab.editingMessageId && (
                      <div
                        role="radiogroup"
                        aria-label={translate("执行中的消息模式")}
                        className="flex rounded-lg bg-[var(--plip-surface-muted)] p-0.5 text-[11px]"
                      >
                        <button
                          type="button"
                          role="radio"
                          aria-checked={sendMode === 'steer'}
                          onClick={() => setSendMode('steer')}
                          title={translate("执行中立即补充引导当前任务")}
                          className={`rounded-md px-2 py-0.5 transition cursor-pointer ${
                            sendMode === 'steer'
                              ? 'bg-[var(--plip-surface)] font-semibold text-[var(--plip-accent)] shadow-2xs'
                              : 'text-[var(--plip-ink-muted)]'
                          }`}
                        >
                          {translate("引导")}
                        </button>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={sendMode === 'queue'}
                          onClick={() => setSendMode('queue')}
                          title={translate("当前任务完成后按顺序排队执行")}
                          className={`rounded-md px-2 py-0.5 transition cursor-pointer ${
                            sendMode === 'queue'
                              ? 'bg-[var(--plip-surface)] font-semibold text-[var(--plip-accent)] shadow-2xs'
                              : 'text-[var(--plip-ink-muted)]'
                          }`}
                        >
                          {translate("排队")}
                        </button>
                      </div>
                    )}

                    {activeTab.running && (
                      <button
                        type="button"
                        onClick={() => abortControllersRef.current.get(activeTab.key)?.abort()}
                        aria-label={translate("停止回复")}
                        className="flex h-8 items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-xs font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white transition cursor-pointer"
                      >
                        <Square className="h-3 w-3 fill-current" />
                        <span>{translate("停止")}</span>
                      </button>
                    )}

                    <button
                      type="submit"
                      disabled={!activeTab.draft.trim()}
                      aria-label={translate("发送消息")}
                      className="flex h-8 items-center gap-1.5 rounded-lg bg-[var(--plip-accent)] px-3 text-xs font-semibold text-white transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-40 cursor-pointer"
                    >
                      <Send className="size-4" />
                      <span>
                        {activeTab.editingMessageId
                          ? translate("重新发送")
                          : activeTab.running
                          ? sendMode === 'queue'
                            ? translate("加入队列")
                            : translate("发送引导")
                          : translate("发送")}
                      </span>
                    </button>
                  </div>
                </div>
              </div>

              {/* Bottom Keyboard Hint & Live Feedback Footer */}
              {!shortWindow && (
                <div className="plip-chat-composer-hint flex items-center justify-between gap-2 px-0.5 text-[10.5px] text-[var(--plip-ink-muted)] select-none">
                  <span className="flex items-center gap-1 truncate">
                    {feedback ? (
                      <>
                        <Check className="h-3 w-3 text-emerald-500 shrink-0" />
                        <span className="text-emerald-600 dark:text-emerald-400">{feedback}</span>
                      </>
                    ) : (
                      <span>
                        {sendMode === 'queue'
                          ? translate("空闲时直接开始，执行中按顺序排队")
                          : translate("空闲时直接开始，执行中可随时补充引导")}
                      </span>
                    )}
                  </span>
                  <span className="hidden sm:inline shrink-0">
                    {composeExpanded ? translate("⌘ / Ctrl + Enter 发送") : translate("Enter 发送 · Shift + Enter 换行")}
                  </span>
                </div>
              )}
            </form>
          </>
        )}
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
            >
              {edge === 'se' && (
                <span className="pointer-events-none absolute right-1 bottom-1 h-2 w-2 rounded-br-[2px] border-r-2 border-b-2 border-[var(--plip-border-strong)]" />
              )}
            </span>
          );
        })}
    </section>
  );
  return embeddedHost ? createPortal(panel, embeddedHost) : <PopoverPresence>{panel}</PopoverPresence>;
}
