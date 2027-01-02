import {
  BookmarkPlus,
  DrawerCloseButton,
  ExternalLink,
  MessageSquare,
  ReaderSlideDrawer,
  readerDrawerHeaderPadding,
  Send,
  Square,
  Trash2,
  uid,
  X,
} from '../../../core/plugins/hostSdk';
import { chatModelName, missingChatField } from '../../../core/plugins/hostAiSdk';
import { translate } from '../i18n';
import React, { memo, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import type { AiChatMessage, AiSettings, BookMeta, ChapterData } from '../../../types/book';

const STREAM_COMMIT_INTERVAL_MS = 32;

interface AiCompanionDrawerProps {
  book: BookMeta;
  currentChapter: ChapterData;
  messages: AiChatMessage[];
  aiSettings: AiSettings;
  onOpenAiSettings: () => void;
  pendingQuote?: { text: string; blockIndex: number; autoTrigger?: boolean; prompt?: string } | null;
  onClearPendingQuote: () => void;
  onUpdateMessages: (messages: AiChatMessage[]) => void;
  onJumpToReference: (chapterIndex: number, blockIndex: number) => void;
  onSaveAsThought?: (content: string, quote?: string, blockIndex?: number) => void;
  onClose: () => void;
}

function renderSimpleMarkdown(text: string): React.ReactNode {
  const lines = text.split('\n');
  return lines.map((line, i) => {
    const trimmed = line.trim();
    if (!trimmed) return <div key={i} className="h-1.5" />;

    const formatInline = (str: string) =>
      str.split(/(\*\*[^*]+\*\*|`[^`]+`)/g).map((part, idx) => {
        if (part.startsWith('**') && part.endsWith('**')) {
          return (
            <strong key={idx} className="font-semibold text-[var(--plip-ink)]">
              {part.slice(2, -2)}
            </strong>
          );
        }
        if (part.startsWith('`') && part.endsWith('`')) {
          return (
            <code
              key={idx}
              className="rounded bg-[var(--plip-accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--plip-accent)]"
            >
              {part.slice(1, -1)}
            </code>
          );
        }
        return <React.Fragment key={idx}>{part}</React.Fragment>;
      });

    if (trimmed.startsWith('### ')) {
      return (
        <h4 key={i} className="mt-2 mb-1 text-[13px] font-semibold text-[var(--plip-ink)]">
          {formatInline(trimmed.slice(4))}
        </h4>
      );
    }
    if (trimmed.startsWith('## ')) {
      return (
        <h4 key={i} className="mt-2 mb-1 text-sm font-semibold text-[var(--plip-ink)]">
          {formatInline(trimmed.slice(3))}
        </h4>
      );
    }
    if (trimmed.startsWith('> ')) {
      return (
        <div
          key={i}
          className="my-1.5 rounded-lg bg-[var(--plip-quote-bg)] px-2.5 py-1.5 text-[11px] text-[var(--plip-ink-muted)]"
        >
          {formatInline(trimmed.slice(2))}
        </div>
      );
    }
    if (/^[-*]\s+/.test(trimmed)) {
      return (
        <div key={i} className="flex gap-1.5 pl-1 leading-relaxed">
          <span className="text-[var(--plip-accent)]">•</span>
          <span>{formatInline(trimmed.replace(/^[-*]\s+/, ''))}</span>
        </div>
      );
    }
    if (/^\d+\.\s+/.test(trimmed)) {
      const m = trimmed.match(/^(\d+\.)\s+(.*)$/);
      if (m) {
        return (
          <div key={i} className="flex gap-1.5 pl-0.5 leading-relaxed">
            <span className="shrink-0 font-semibold text-[var(--plip-accent)]">{m[1]}</span>
            <span>{formatInline(m[2])}</span>
          </div>
        );
      }
    }
    return (
      <p key={i} className="leading-relaxed">
        {formatInline(trimmed)}
      </p>
    );
  });
}

interface CompanionMessageRowProps {
  msg: AiChatMessage;
  onJumpToReference: (chapterIndex: number, blockIndex: number) => void;
  onClose: () => void;
  onSaveAsThought?: (content: string, quote?: string, blockIndex?: number) => void;
}

const CompanionMessageRow = memo(function CompanionMessageRow({
  msg,
  onJumpToReference,
  onClose,
  onSaveAsThought,
}: CompanionMessageRowProps) {
  const renderedMarkdown = useMemo(
    () => (msg.role === 'user' ? null : renderSimpleMarkdown(msg.content)),
    [msg.role, msg.content],
  );

  return (
    <div className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}>
      {msg.quote && msg.role === 'user' && (
        <div className="mb-1.5 max-w-[88%] rounded-lg bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-[11px] text-[var(--plip-ink-soft)] line-clamp-3">
          “{msg.quote}”
        </div>
      )}

      <div
        className={`rounded-2xl px-3.5 py-2.5 text-[13px] ${
          msg.role === 'user'
            ? 'max-w-[92%] bg-[var(--plip-accent-soft)] text-[var(--plip-ink)] rounded-br-sm'
            : 'plip-eink-card w-full bg-[var(--plip-card-bg)] text-[var(--plip-ink)] shadow-[var(--plip-settings-card-shadow)] rounded-bl-sm space-y-1.5'
        }`}
      >
        {msg.role === 'user' ? (
          <p className="select-text whitespace-pre-wrap leading-relaxed">{msg.content}</p>
        ) : (
          <>
            <div className="select-text space-y-1">{renderedMarkdown}</div>

            {/* Full-book clickable references */}
            {msg.references && msg.references.length > 0 && (
              <div className="mt-3 space-y-1.5">
                <div className="text-[11px] font-semibold text-[var(--plip-ink-muted)]">
                  {translate("原文出处（点击跳转）")}
                </div>
                {msg.references.map((ref, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => {
                      onJumpToReference(ref.chapterIndex, ref.blockIndex);
                      onClose();
                    }}
                    className="flex w-full items-start justify-between gap-2 rounded-xl bg-[var(--plip-ctrl-fill)] px-2.5 py-2 text-left shadow-[var(--plip-field-shadow)] transition hover:bg-[var(--plip-accent-soft)] cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="text-[11px] leading-snug font-semibold text-[var(--plip-accent)] [overflow-wrap:anywhere]">
                        {ref.chapterTitle}
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-[11px] text-[var(--plip-ink-soft)]">
                        {ref.excerpt}
                      </div>
                    </div>
                    <ExternalLink className="mt-0.5 h-3 w-3 shrink-0 text-[var(--plip-accent)]" />
                  </button>
                ))}
              </div>
            )}

            {/* Save AI insight as book thought */}
            {onSaveAsThought && (
              <div className="mt-2.5 flex justify-end pt-0.5">
                <button
                  type="button"
                  onClick={() =>
                    onSaveAsThought(msg.content.replace(/[#*`>]/g, '').trim(), msg.quote)
                  }
                  className="plip-nav-hit relative inline-flex items-center gap-1 rounded-[var(--plip-control-radius-sm)] px-2 py-0.5 text-[11px] font-medium text-[var(--plip-ink-muted)] transition-colors hover:text-[var(--plip-accent)] cursor-pointer"
                >
                  <BookmarkPlus className="h-3 w-3" />
                  <span>{translate("存为本书想法")}</span>
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
});

export function AiCompanionDrawer({
  book,
  currentChapter,
  messages,
  aiSettings,
  onOpenAiSettings,
  pendingQuote,
  onClearPendingQuote,
  onUpdateMessages,
  onJumpToReference,
  onSaveAsThought,
  onClose,
}: AiCompanionDrawerProps) {
  const chatReady = !missingChatField(aiSettings);
  const [input, setInput] = useState('');
  const [isGenerating, setIsGenerating] = useState(false);
  const [streamingContent, setStreamingContent] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const scrollViewportRef = useRef<HTMLDivElement>(null);
  const scrollListRef = useRef<HTMLDivElement>(null);
  const followLatestRef = useRef(true);
  const scrollRafRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef(0);
  const isProgrammaticScrollRef = useRef(false);
  const autoTriggeredQuoteRef = useRef<string | null>(null);
  const accumulatedStreamRef = useRef('');
  const pendingStreamRef = useRef<string | null>(null);
  const streamFrameRef = useRef<number | null>(null);
  const streamTimerRef = useRef<number | null>(null);
  const lastStreamCommitAtRef = useRef(0);

  const syncListScrolled = useCallback((scrolled: boolean) => {
    const viewport = scrollViewportRef.current;
    if (!viewport) return;
    const next = scrolled ? 'true' : 'false';
    if (viewport.dataset.scrolled !== next) {
      viewport.dataset.scrolled = next;
    }
  }, []);

  const cancelScheduledStreamFlush = useCallback(() => {
    if (streamTimerRef.current !== null) {
      window.clearTimeout(streamTimerRef.current);
      streamTimerRef.current = null;
    }
    if (streamFrameRef.current !== null) {
      cancelAnimationFrame(streamFrameRef.current);
      streamFrameRef.current = null;
    }
  }, []);

  const flushStreamingNow = useCallback(() => {
    cancelScheduledStreamFlush();
    const latest = pendingStreamRef.current;
    if (latest === null) return;
    pendingStreamRef.current = null;
    lastStreamCommitAtRef.current = performance.now();
    setStreamingContent((prev) => (prev === latest ? prev : latest));
  }, [cancelScheduledStreamFlush]);

  const scheduleStreamFlush = useCallback(() => {
    if (streamFrameRef.current !== null || streamTimerRef.current !== null) return;
    const elapsed = performance.now() - lastStreamCommitAtRef.current;
    if (elapsed >= STREAM_COMMIT_INTERVAL_MS) {
      streamFrameRef.current = requestAnimationFrame(() => {
        streamFrameRef.current = null;
        flushStreamingNow();
      });
    } else {
      streamTimerRef.current = window.setTimeout(() => {
        streamTimerRef.current = null;
        if (pendingStreamRef.current !== null && streamFrameRef.current === null) {
          streamFrameRef.current = requestAnimationFrame(() => {
            streamFrameRef.current = null;
            flushStreamingNow();
          });
        }
      }, STREAM_COMMIT_INTERVAL_MS - elapsed);
    }
  }, [flushStreamingNow]);

  const scheduleScrollToBottom = useCallback((force = false) => {
    if (force) followLatestRef.current = true;
    if (!followLatestRef.current) return;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = scrollListRef.current;
      if (!el || !followLatestRef.current) return;
      isProgrammaticScrollRef.current = true;
      el.scrollTop = el.scrollHeight;
      const appliedTop = el.scrollTop;
      isProgrammaticScrollRef.current = false;
      lastScrollTopRef.current = appliedTop;
      syncListScrolled(appliedTop > 4);
    });
  }, [syncListScrolled]);

  const handleListScroll = useCallback((event: React.UIEvent<HTMLDivElement>) => {
    const el = event.currentTarget;
    const top = el.scrollTop;
    syncListScrolled(top > 4);
    if (isProgrammaticScrollRef.current) {
      lastScrollTopRef.current = top;
      return;
    }
    const distanceFromBottom = el.scrollHeight - el.clientHeight - top;
    const scrolledUp = top < lastScrollTopRef.current - 1;
    lastScrollTopRef.current = top;
    if (scrolledUp && distanceFromBottom > 12) {
      followLatestRef.current = false;
      if (scrollRafRef.current !== null) {
        cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = null;
      }
    } else if (distanceFromBottom <= 48) {
      followLatestRef.current = true;
    }
  }, [syncListScrolled]);

  useEffect(() => () => {
    abortRef.current?.abort();
    abortRef.current = null;
    cancelScheduledStreamFlush();
    if (scrollRafRef.current !== null) {
      cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
  }, [cancelScheduledStreamFlush]);

  useEffect(() => {
    scheduleScrollToBottom(false);
  }, [messages, streamingContent, isGenerating, scheduleScrollToBottom]);

  const sendPrompt = async (
    promptText: string,
    options?: { quote?: string }
  ) => {
    const trimmed = promptText.trim();
    if (!trimmed || isGenerating) return;
    if (!chatReady) {
      setInput((draft) => draft || promptText);
      onOpenAiSettings();
      return;
    }

    const quoteToUse = options?.quote ?? pendingQuote?.text;

    const userMsg: AiChatMessage = {
      id: uid('ai_u'),
      role: 'user',
      content: trimmed,
      quote: quoteToUse,
      chapterIndex: currentChapter.index,
      createdAt: Date.now(),
    };

    const nextHistory = [...messages, userMsg];
    onUpdateMessages(nextHistory);
    setInput('');
    if (pendingQuote) onClearPendingQuote();

    // Custom OpenAI-compatible API streaming mode
    cancelScheduledStreamFlush();
    accumulatedStreamRef.current = '';
    pendingStreamRef.current = null;
    lastStreamCommitAtRef.current = 0;
    scheduleScrollToBottom(true);
    setIsGenerating(true);
    setStreamingContent('');
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const { streamApiAiCompletion } = await import('../aiService');
      controller.signal.throwIfAborted();
      await streamApiAiCompletion({
        settings: aiSettings,
        book,
        currentChapter,
        history: messages,
        userPrompt: trimmed,
        quote: quoteToUse,
        signal: controller.signal,
        onToken: (delta) => {
          accumulatedStreamRef.current += delta;
          pendingStreamRef.current = accumulatedStreamRef.current;
          scheduleStreamFlush();
        },
      });

      flushStreamingNow();
      const accumulated = accumulatedStreamRef.current;
      const assistantMsg: AiChatMessage = {
        id: uid('ai_a'),
        role: 'assistant',
        content: accumulated || translate("（接口未返回文本内容）"),
        quote: quoteToUse,
        chapterIndex: currentChapter.index,
        createdAt: Date.now(),
      };
      onUpdateMessages([...nextHistory, assistantMsg]);
    } catch (err) {
      if (!controller.signal.aborted && (err as Error).name !== 'AbortError') {
        const errorMsg: AiChatMessage = {
          id: uid('ai_err'),
          role: 'assistant',
          content: translate("**请求出错**：{message}\n\n请前往「我的 → 设置 → AI 与翻译」检查 API 配置。", { message: (err as Error).message }),
          createdAt: Date.now(),
        };
        onUpdateMessages([...nextHistory, errorMsg]);
      }
    } finally {
      cancelScheduledStreamFlush();
      accumulatedStreamRef.current = '';
      pendingStreamRef.current = null;
      setIsGenerating(false);
      setStreamingContent('');
      abortRef.current = null;
    }
  };

  // Auto-run explanation when triggered from text selection toolbar
  const autoRunPendingQuote = useEffectEvent(() => {
    if (!pendingQuote?.text) {
      autoTriggeredQuoteRef.current = null;
      return;
    }
    if (
      pendingQuote.autoTrigger &&
      autoTriggeredQuoteRef.current !== pendingQuote.text
    ) {
      autoTriggeredQuoteRef.current = pendingQuote.text;
      sendPrompt(pendingQuote.prompt ?? translate("请结合上下文释义并赏析这段原文"), {
        quote: pendingQuote.text,
      });
    }
  });

  useEffect(() => {
    autoRunPendingQuote();
  }, [pendingQuote, autoRunPendingQuote]);

  const stopGenerating = () => {
    cancelScheduledStreamFlush();
    abortRef.current?.abort();
    const partial = accumulatedStreamRef.current || streamingContent;
    accumulatedStreamRef.current = '';
    pendingStreamRef.current = null;
    setIsGenerating(false);
    if (partial) {
      onUpdateMessages([
        ...messages,
        {
          id: uid('ai_a'),
          role: 'assistant',
          content: partial + translate("\n\n*（已手动停止生成）*"),
          createdAt: Date.now(),
        },
      ]);
      setStreamingContent('');
    }
  };

  return (
    <ReaderSlideDrawer side="right" label={translate("AI")} maxWidth="sm:max-w-[440px]" onClose={onClose}>
      <div data-keyboard-chat="" className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Header */}
      <div
        className={`flex items-center justify-between gap-2 px-4 sm:px-5 pb-3.5 ${readerDrawerHeaderPadding('sm:pt-3.5')}`}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]">
            <MessageSquare className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <h3 className="text-[15px] font-semibold shrink-0">{translate("AI")}</h3>
              <button type="button" onClick={onOpenAiSettings} aria-haspopup="dialog" title={translate("AI 设置")}
                className="plip-nav-hit relative cursor-pointer truncate rounded-[var(--plip-control-radius-sm)] px-2 py-0.5 text-[11px] font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft-solid)]">
                {chatReady ? chatModelName(aiSettings) : translate("配置对话模型")}
              </button>
            </div>
            <p
              title={currentChapter.title}
              className="truncate text-[11px] leading-snug text-[var(--plip-ink-muted)]"
            >
              {translate("当前章节：")}{currentChapter.title}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-1">
          {messages.length > 0 && (
            <button
              type="button"
              onClick={() => {
                onUpdateMessages([]);
                syncListScrolled(false);
              }}
              aria-label={translate("清空对话")}
              title={translate("清空对话")}
              className="plip-nav-hit relative flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--plip-ink-muted)] hover:bg-[var(--plip-danger-soft)] hover:text-[var(--plip-danger)] transition cursor-pointer"
            >
              <Trash2 className="size-3.5" />
            </button>
          )}
          <DrawerCloseButton onClose={onClose} />
        </div>
      </div>

        {/* Quick Action Chips */}
        <div className="flex shrink-0 flex-wrap gap-1.5 px-4 sm:px-5 pt-0.5 pb-2.5">
          <button
            type="button"
            onClick={() => sendPrompt(translate("帮我速览当前章节的核心内容"))}
            data-variant="secondary"
            data-size="sm"
            className="plip-btn plip-press-control plip-nav-hit relative"
          >
            {translate("本章速览")}
          </button>
          <button
            type="button"
            onClick={() => sendPrompt(translate("提炼本章的核心要点与关键词"))}
            data-variant="secondary"
            data-size="sm"
            className="plip-btn plip-press-control plip-nav-hit relative"
          >
            {translate("核心要点")}
          </button>
        </div>

        {/* Chat Messages */}
        <div
          ref={scrollViewportRef}
          style={{ '--plip-mask-bottom': '24px' } as React.CSSProperties}
          className="plip-scroll-viewport relative flex min-h-0 flex-1 flex-col"
        >
        <div
          ref={scrollListRef}
          onScroll={handleListScroll}
          className="min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-4 sm:px-5 pt-3 pb-6 space-y-4 text-[13px]"
        >
          {messages.length === 0 && !streamingContent && !isGenerating && (
            <div className="plip-eink-card rounded-2xl bg-[var(--plip-card-bg)] p-5 text-center shadow-[var(--plip-settings-card-shadow)] space-y-2">
              <MessageSquare className="mx-auto h-7 w-7 text-[var(--plip-accent)] opacity-85" />
              <h4 className="text-sm font-semibold text-[var(--plip-ink)]">
                {translate("随时与本书对话")}
              </h4>
              <p className="text-xs leading-relaxed text-[var(--plip-ink-muted)]">
                {translate("点击上方「本章速览」快速掌握脉络，或在正文中划选任意段落点击「AI 释义」，也可以直接提问书中的人物、概念与细节。")}
              </p>
            </div>
          )}

          {messages.map((msg) => (
            <CompanionMessageRow
              key={msg.id}
              msg={msg}
              onJumpToReference={onJumpToReference}
              onClose={onClose}
              onSaveAsThought={onSaveAsThought}
            />
          ))}

          {isGenerating && !streamingContent && (
            <div className="flex flex-col items-start">
              <div
                role="status"
                className="plip-eink-card flex items-center gap-2 rounded-2xl rounded-bl-sm bg-[var(--plip-card-bg)] px-3.5 py-2.5 text-xs text-[var(--plip-ink-muted)] shadow-[var(--plip-settings-card-shadow)]"
              >
                <span>{translate("正在阅读与查找资料")}</span>
                <span className="inline-flex gap-1" aria-hidden="true">
                  <span className="size-1 rounded-full bg-[var(--plip-accent)] motion-safe:animate-pulse" />
                  <span className="size-1 rounded-full bg-[var(--plip-accent)] motion-safe:animate-pulse [animation-delay:200ms]" />
                  <span className="size-1 rounded-full bg-[var(--plip-accent)] motion-safe:animate-pulse [animation-delay:400ms]" />
                </span>
              </div>
            </div>
          )}

          {streamingContent && (
            <div className="flex flex-col items-start">
              <div className="plip-eink-card select-text w-full rounded-2xl rounded-bl-sm bg-[var(--plip-card-bg)] px-3.5 py-2.5 text-[13px] text-[var(--plip-ink)] shadow-[var(--plip-settings-card-shadow)] space-y-1">
                {renderSimpleMarkdown(streamingContent)}
                <span className="inline-block h-3 w-1.5 motion-safe:animate-pulse bg-[var(--plip-accent)] align-middle" />
              </div>
            </div>
          )}
        </div>
        </div>

        {/* Input Composer */}
        <div data-keyboard-composer="compact" className="shrink-0 bg-[var(--plip-surface)] px-4 sm:px-5 pt-2 pb-[max(0.75rem,var(--plip-safe-bottom))]">
          {pendingQuote && !pendingQuote.autoTrigger && (
            <div className="mb-2 flex items-start justify-between gap-2 rounded-xl bg-[var(--plip-surface-muted)] px-3 py-1.5 text-[11px]">
              <span className="line-clamp-2 text-[var(--plip-ink-soft)]">
                {translate("引用：“{quote}”", { quote: pendingQuote.text })}
              </span>
              <button
                type="button"
                aria-label={translate("移除")}
                onClick={onClearPendingQuote}
                className="plip-close-button plip-close-clear grid shrink-0 place-items-center cursor-pointer"
              >
                <X aria-hidden="true" />
              </button>
            </div>
          )}

          <div className="flex items-end gap-2">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  sendPrompt(input);
                }
              }}
              rows={2}
              placeholder={translate("针对本章或全书提问…（Enter 发送）")}
              className="plip-chat-input min-w-0 flex-1 resize-none rounded-xl px-3 py-2 text-xs leading-relaxed text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)]"
            />
            {isGenerating ? (
              <button
                type="button"
                onClick={stopGenerating}
                className="plip-press-control plip-nav-hit relative flex size-7 shrink-0 items-center justify-center rounded-full bg-[var(--plip-danger-soft)] text-[var(--plip-danger)] transition hover:bg-[var(--plip-danger-hover)] cursor-pointer"
                title={translate("停止生成")}
              >
                <Square className="h-3.5 w-3.5 fill-current" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => sendPrompt(input)}
                disabled={!input.trim()}
                className="plip-press-control plip-nav-hit relative flex size-7 shrink-0 items-center justify-center rounded-full transition enabled:cursor-pointer enabled:bg-[var(--plip-accent)] enabled:text-[var(--plip-on-accent)] enabled:shadow-[0_2px_8px_-2px_color-mix(in_srgb,var(--plip-accent)_38%,transparent),0_1px_2px_rgba(15,23,43,0.08)] enabled:hover:bg-[var(--plip-accent-hover)] disabled:cursor-not-allowed disabled:bg-[var(--plip-accent-soft-solid)] disabled:text-[var(--plip-accent)]/75 disabled:shadow-none"
                title={translate("发送")}
              >
                <Send className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>
    </ReaderSlideDrawer>
  );
}
