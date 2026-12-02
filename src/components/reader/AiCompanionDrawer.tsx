import { useMotionClosing } from '../common/MotionPresence';
import { chatModelName, missingChatField } from '../../lib/ai/modelSettings';
import { translate } from '../../lib/i18n';
import React, { useEffect, useRef, useState } from 'react';
import {
  BookmarkPlus,
  ExternalLink,
  Send,
  Sparkles,
  Square,
  Trash2,
  X,
} from '../icons/IconfontIcons';
import type { AiChatMessage, AiSettings, BookMeta, ChapterData } from '../../types/book';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { uid } from '../../lib/utils';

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
  onSaveAsThought: (content: string, quote?: string, blockIndex?: number) => void;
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
        <h4 key={i} className="mt-2 mb-1 text-[13px] font-bold text-[var(--plip-ink)]">
          {formatInline(trimmed.slice(4))}
        </h4>
      );
    }
    if (trimmed.startsWith('## ')) {
      return (
        <h4 key={i} className="mt-2 mb-1 text-sm font-bold text-[var(--plip-ink)]">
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
  const bottomRef = useRef<HTMLDivElement>(null);
  const autoTriggeredQuoteRef = useRef<string | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, streamingContent]);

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
    setIsGenerating(true);
    setStreamingContent('');
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const { streamApiAiCompletion } = await import('../../lib/ai/aiService');
      controller.signal.throwIfAborted();
      let accumulated = '';
      await streamApiAiCompletion({
        settings: aiSettings,
        book,
        currentChapter,
        history: messages,
        userPrompt: trimmed,
        quote: quoteToUse,
        signal: controller.signal,
        onToken: (delta) => {
          accumulated += delta;
          setStreamingContent(accumulated);
        },
      });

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
          content: translate("**请求出错**：{message}\n\n请前往「我的 → 设置 → AI 设置」检查 API 配置。", { message: (err as Error).message }),
          createdAt: Date.now(),
        };
        onUpdateMessages([...nextHistory, errorMsg]);
      }
    } finally {
      setIsGenerating(false);
      setStreamingContent('');
      abortRef.current = null;
    }
  };

  // Auto-run explanation when triggered from text selection toolbar
  useEffect(() => {
    if (
      pendingQuote?.autoTrigger &&
      pendingQuote.text &&
      autoTriggeredQuoteRef.current !== pendingQuote.text
    ) {
      autoTriggeredQuoteRef.current = pendingQuote.text;
      sendPrompt(pendingQuote.prompt ?? translate("请结合上下文释义并赏析这段原文"), {
        quote: pendingQuote.text,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingQuote]);

  const stopGenerating = () => {
    abortRef.current?.abort();
    setIsGenerating(false);
    if (streamingContent) {
      onUpdateMessages([
        ...messages,
        {
          id: uid('ai_a'),
          role: 'assistant',
          content: streamingContent + translate("\n\n*（已手动停止生成）*"),
          createdAt: Date.now(),
        },
      ]);
      setStreamingContent('');
    }
  };

  const closing = useMotionClosing();
  return (
    <div
      data-motion-state={closing ? 'closing' : 'open'}
      inert={closing}
      aria-hidden={closing || undefined}
      className={`plip-motion-overlay plip-reader-drawer-overlay fixed inset-0 z-40 flex justify-end bg-black/30 backdrop-blur-[1px] ${
        isTauriApp() ? 'pointer-fine:sm:pt-9' : ''
      }`}
      onClick={onClose}
    >
      <aside
        data-ios-back-reader-panel={closing ? undefined : ''}
        onClick={(e) => e.stopPropagation()}
        className="plip-motion-panel plip-motion-panel-right flex h-full w-full max-w-[440px] flex-col overflow-hidden sm:rounded-2xl border-l sm:border border-[var(--plip-border)] bg-[var(--plip-surface)] shadow-[var(--plip-shadow-lg)] plip-safe-bottom"
      >
        {/* Header */}
        <div
          className={`flex items-center justify-between gap-2 border-b border-[var(--plip-border)] px-4 pb-3.5 ${
            isTauriApp()
              ? 'pt-[max(14px,calc(env(safe-area-inset-top,0px)+8px))] pointer-fine:pt-9 sm:pt-3.5 sm:pointer-fine:pt-3.5'
              : 'pt-[max(14px,calc(env(safe-area-inset-top,0px)+8px))] sm:pt-3.5'
          }`}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br from-violet-500 to-[#1B88EE] text-white">
              <Sparkles className="h-4 w-4" />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1.5">
                <h3 className="text-sm font-bold shrink-0">{translate("AI")}</h3>
                <button type="button" onClick={onOpenAiSettings} aria-haspopup="dialog" title={translate("AI 设置")}
                  className="cursor-pointer truncate rounded-md px-2 py-0.5 text-[10px] font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]">
                  {chatReady ? chatModelName(aiSettings) : translate("配置对话模型")}
                </button>
              </div>
              <p className="text-[11px] text-[var(--plip-ink-muted)] truncate">
                {translate("当前章节：")}{currentChapter.title}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-1">
            {messages.length > 0 && (
              <button
                onClick={() => onUpdateMessages([])}
                title={translate("清空对话")}
                className="rounded-full p-1 text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-red-500 cursor-pointer"
              >
                <Trash2 className="h-4 w-4" />
              </button>
            )}
            <button
              onClick={onClose}
              className="rounded-full p-1 text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] cursor-pointer plip-close-button"
            >
              <X className="size-3.5" />
            </button>
          </div>
        </div>

        {/* Quick Action Chips */}
        <div className="flex flex-wrap gap-1.5 border-b border-[var(--plip-border)] px-4 py-2.5">
          <button
            onClick={() => sendPrompt(translate("帮我速览当前章节的核心内容"))}
            className="rounded-full bg-[var(--plip-surface-muted)] px-3 py-1 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-accent)] cursor-pointer"
          >
            {translate("本章速览")}
          </button>
          <button
            onClick={() => sendPrompt(translate("提炼本章的核心要点与关键词"))}
            className="rounded-full bg-[var(--plip-surface-muted)] px-3 py-1 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-accent)] cursor-pointer"
          >
            {translate("核心要点")}
          </button>
          <button
            onClick={() => sendPrompt(translate("基于本章提出几个延伸思考题"))}
            className="rounded-full bg-[var(--plip-surface-muted)] px-3 py-1 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-accent)] cursor-pointer"
          >
            {translate("延伸思考题")}
          </button>
        </div>

        {/* Chat Messages */}
        <div className="flex-1 overflow-y-auto px-4 py-4 space-y-4 text-xs">
          {messages.length === 0 && !streamingContent && (
            <div className="rounded-2xl bg-[var(--plip-surface-muted)]/65 p-5 text-center space-y-2">
              <Sparkles className="mx-auto h-7 w-7 text-[var(--plip-accent)] opacity-85" />
              <h4 className="text-sm font-semibold text-[var(--plip-ink)]">
                {translate("随时与本书对话")}
              </h4>
              <p className="text-xs leading-relaxed text-[var(--plip-ink-muted)]">
                {translate("点击上方「本章速览」快速掌握脉络，或在正文中划选任意段落点击「AI 释义」，也可以直接提问书中的人物、概念与细节。")}
              </p>
            </div>
          )}

          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`flex flex-col ${msg.role === 'user' ? 'items-end' : 'items-start'}`}
            >
              {msg.quote && msg.role === 'user' && (
                <div className="mb-1.5 max-w-[88%] rounded-lg bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-[11px] text-[var(--plip-ink-soft)] line-clamp-3">
                  “{msg.quote}”
                </div>
              )}

              <div
                className={`max-w-[92%] rounded-2xl px-3.5 py-2.5 ${
                  msg.role === 'user'
                    ? 'bg-[var(--plip-accent)] text-white rounded-br-sm'
                    : 'bg-[var(--plip-paper)] text-[var(--plip-ink-soft)] rounded-bl-sm space-y-1.5'
                }`}
              >
                {msg.role === 'user' ? (
                  <p className="whitespace-pre-wrap leading-relaxed">{msg.content}</p>
                ) : (
                  <>
                    <div className="space-y-1">{renderSimpleMarkdown(msg.content)}</div>

                    {/* Full-book clickable references */}
                    {msg.references && msg.references.length > 0 && (
                      <div className="mt-2.5 space-y-1.5 border-t border-[var(--plip-border)] pt-2">
                        <div className="text-[10px] font-semibold text-[var(--plip-ink-muted)]">
                          {translate("原文出处（点击跳转）")}
                        </div>
                        {msg.references.map((ref, idx) => (
                          <button
                            key={idx}
                            onClick={() => {
                              onJumpToReference(ref.chapterIndex, ref.blockIndex);
                              onClose();
                            }}
                            className="flex w-full items-start justify-between gap-2 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-left transition hover:bg-[var(--plip-accent-soft)] cursor-pointer"
                          >
                            <div className="min-w-0">
                              <div className="text-[11px] font-semibold text-[var(--plip-accent)] truncate">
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
                    <div className="mt-2 flex justify-end border-t border-[var(--plip-border)] pt-1.5">
                      <button
                        onClick={() =>
                          onSaveAsThought(msg.content.replace(/[#*`>]/g, '').trim(), msg.quote)
                        }
                        className="flex items-center gap-1 text-[11px] font-medium text-[var(--plip-ink-muted)] hover:text-[var(--plip-accent)] cursor-pointer"
                      >
                        <BookmarkPlus className="h-3 w-3" />
                        <span>{translate("存为本书想法")}</span>
                      </button>
                    </div>
                  </>
                )}
              </div>
            </div>
          ))}

          {streamingContent && (
            <div className="flex flex-col items-start">
              <div className="max-w-[92%] rounded-2xl rounded-bl-sm bg-[var(--plip-paper)] px-3.5 py-2.5 text-[var(--plip-ink-soft)] space-y-1">
                {renderSimpleMarkdown(streamingContent)}
                <span className="inline-block h-3 w-1.5 animate-pulse bg-[var(--plip-accent)] align-middle" />
              </div>
            </div>
          )}

          <div ref={bottomRef} />
        </div>

        {/* Input Composer */}
        <div className="border-t border-[var(--plip-border)] bg-[var(--plip-surface-muted)]/60 p-3">
          {pendingQuote && !pendingQuote.autoTrigger && (
            <div className="mb-2 flex items-start justify-between gap-2 rounded-lg bg-[var(--plip-surface)] px-2.5 py-1.5 text-[11px]">
              <span className="line-clamp-2 text-[var(--plip-ink-soft)]">
                {translate("引用：“{quote}”", { quote: pendingQuote.text })}
              </span>
              <button
                onClick={onClearPendingQuote}
                className="text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)] cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          <div className="flex items-end gap-2">
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  sendPrompt(input);
                }
              }}
              rows={2}
              placeholder={translate("针对本章或全书提问…（Enter 发送）")}
              className="plip-chat-input min-w-0 flex-1 resize-none rounded-xl bg-[var(--plip-surface)] px-3 py-2 text-xs leading-relaxed outline-none"
            />
            {isGenerating ? (
              <button
                onClick={stopGenerating}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-red-500 text-white hover:bg-red-600 cursor-pointer"
                title={translate("停止生成")}
              >
                <Square className="h-3.5 w-3.5 fill-current" />
              </button>
            ) : (
              <button
                onClick={() => sendPrompt(input)}
                disabled={!input.trim()}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-[var(--plip-accent)] text-white transition hover:bg-[var(--plip-accent-hover)] disabled:opacity-40 cursor-pointer"
                title={translate("发送")}
              >
                <Send className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}
