import { formatDate, useLocale } from '../../../lib/i18n';
import { translate } from '../i18n';
import { memo, useId, useRef, useState, type RefObject } from 'react';
import {
  BookOpen,
  BookmarkPlus,
  Bot,
  CheckCircle2,
  ChevronDown,
  Copy,
  Database,
  Pencil,
  RefreshCw,
  UserRound,
} from '../../../components/icons/IconfontIcons';
import type { AgentMessage, BookMeta, RagSearchResult } from '../../../types/book';
import { AgentExecutionTimeline } from './AgentExecutionTimeline';
import { AgentMessageMarkdown } from './AgentMessageMarkdown';

export interface AgentMessageActions {
  onCopy: (content: string) => void;
  onBeginEdit: (messageId: string) => void;
  onRetryMessage: (messageId: string) => void;
  onOpenCitation: (hit: RagSearchResult) => void;
  onSaveCitationAsNote?: (hit: RagSearchResult) => void;
}

interface AgentConversationMessageProps {
  message: AgentMessage;
  bookMap: Map<string, BookMeta>;
  busy: boolean;
  showAvatar: boolean;
  actions: RefObject<AgentMessageActions | null>;
  onSaveCitationAsNote?: (hit: RagSearchResult) => void;
  executionActive?: boolean;
  isError?: boolean;
}

function formatMessageTime(ts: number): string {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '';
  return formatDate(d, { hour: "2-digit", minute: "2-digit" });
}

/**
 * Inspired by UniApp-personal AgentConversationMessage.vue:
 * - Clean avatar + timestamp + subtle copy action
 * - Execution timeline with vertical connector
 * - Executed action confirmation pills
 * - Markdown bubble with optional folding on long replies
 * - User turn "编辑" & failed assistant turn "按原消息重试"
 * - Interactive LangChain RAG Document cards ("直达原文" / "存为笔记")
 */
export const AgentConversationMessage = memo(function AgentConversationMessage({
  message,
  bookMap,
  busy,
  showAvatar,
  actions,
  onSaveCitationAsNote,
  executionActive = false,
  isError = false,
}: AgentConversationMessageProps) {
  const saveCitationAsNote = onSaveCitationAsNote ?? actions.current?.onSaveCitationAsNote;
  useLocale();
  const [sourcesView, setSourcesView] = useState<'collapsed' | 'preview' | 'all'>('collapsed');
  const sourcesId = useId();
  const sourcesToggleRef = useRef<HTMLButtonElement>(null);
  const [fullReply, setFullReply] = useState(false);
  const isAssistant = message.role === 'assistant';
  const citations = message.citations ?? [];
  const sourcesExpanded = sourcesView !== 'collapsed';
  const allSources = sourcesView === 'all';
  const visibleSources = sourcesExpanded ? (allSources ? citations : citations.slice(0, 6)) : [];
  const steps = message.steps ?? [];
  const actionsTaken = message.actionsTaken ?? [];

  const shouldFold = isAssistant && citations.length > 0 && message.content.length > 680;
  const displayedContent =
    shouldFold && !fullReply ? message.content.slice(0, 520).trimEnd() + '…' : message.content;

  return (
    <article
      aria-label={isAssistant ? translate("AI 消息") : translate("你的消息")}
      className={`flex items-start gap-2.5 min-w-0 ${isAssistant ? '' : 'flex-row-reverse'}`}
    >
      {/* Avatar */}
      {showAvatar && (
        <span
          aria-hidden="true"
          className="mt-5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]"
        >
          {isAssistant ? <Bot className="h-4 w-4" /> : <UserRound className="h-4 w-4" />}
        </span>
      )}

      {/* Body */}
      <div className={`min-w-0 flex-1 ${isAssistant ? '' : 'flex flex-col items-end'}`}>
        {/* Meta row: time + copy */}
        <header
          className={`mb-1 flex items-center gap-1.5 text-[11px] text-[var(--plip-ink-muted)] ${
            isAssistant ? '' : 'justify-end'
          }`}
        >
          <time>{formatMessageTime(message.createdAt)}</time>
          {message.content && (
            <button
              type="button"
              onClick={() => actions.current?.onCopy(message.content)}
              aria-label={isAssistant ? translate("复制 AI 消息") : translate("复制你的消息")}
              title={translate("复制消息")}
              className="rounded p-0.5 text-[var(--plip-ink-muted)] opacity-65 transition hover:opacity-100 hover:text-[var(--plip-ink)] cursor-pointer"
            >
              <Copy className="size-4" />
            </button>
          )}
        </header>

        {/* LangChain Execution Timeline */}
        {isAssistant && steps.length > 0 && (
          <AgentExecutionTimeline
            messageId={message.id}
            steps={steps}
            active={executionActive}
          />
        )}

        {/* Executed Real App Action Badges */}
        {isAssistant && actionsTaken.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {actionsTaken.map((act, idx) => (
              <span
                key={idx}
                className="inline-flex items-center gap-1 rounded-full bg-emerald-500/12 px-2.5 py-0.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400"
              >
                <CheckCircle2 className="h-3 w-3 shrink-0" />
                <span>{act}</span>
              </span>
            ))}
          </div>
        )}

        {/* Main Message Bubble */}
        {(message.content || message.imageDataUrl) && (
          <div
            className={`w-fit max-w-full rounded-xl px-3.5 py-2.5 ${
              isError
                ? 'bg-[var(--plip-danger-soft)] text-[var(--plip-danger)]'
                : isAssistant
                ? 'bg-[var(--plip-surface-muted)]/85 text-[var(--plip-ink)]'
                : 'max-w-[90%] bg-[var(--plip-accent-soft)] text-[var(--plip-ink)]'
            }`}
          >
            {!isAssistant && message.imageDataUrl && (
              <img
                src={message.imageDataUrl}
                alt={translate("附带图片")}
                className="mb-2 max-h-48 w-auto max-w-full rounded-lg border border-[var(--plip-border)] object-contain"
              />
            )}
            {isAssistant ? (
              <>
                <AgentMessageMarkdown content={displayedContent} renderCitation={index => {
                  const hit = citations[index - 1];
                  const book = hit && bookMap.get(hit.bookId);
                  if (!book || book.isPrivate) return undefined;
                  return (
                    <button type="button" aria-label={translate("查看出处 {index}", { index })}
                      title={`${hit.bookTitle} · ${hit.chapterTitle}`}
                      onClick={() => actions.current?.onOpenCitation(hit)}
                      className="rounded px-0.5 font-semibold text-[var(--plip-accent)] hover:underline cursor-pointer">
                      [{index}]
                    </button>
                  );
                }} />
                {shouldFold && (
                  <button
                    type="button"
                    onClick={() => setFullReply((v) => !v)}
                    className="mt-2 text-xs font-medium text-[var(--plip-accent)] hover:underline cursor-pointer"
                  >
                    {fullReply ? translate("收起完整回复") : translate("查看完整回复")}
                  </button>
                )}
              </>
            ) : (
              <p className="whitespace-pre-wrap break-words text-[13.5px] leading-[1.65]">
                {message.content}
              </p>
            )}
          </div>
        )}

        {/* User Message Edit Action */}
        {!isAssistant && (
          <div className="mt-1 flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => actions.current?.onBeginEdit(message.id)}
              className="flex items-center gap-1 rounded px-1.5 py-0.5 text-[11.5px] text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-40 cursor-pointer"
            >
              <Pencil className="size-4" />
              <span>{translate("编辑")}</span>
            </button>
          </div>
        )}

        {/* Failed Assistant Retry Action */}
        {isAssistant && isError && (
          <div className="mt-1.5 flex items-center gap-2 text-[11.5px] text-[var(--plip-ink-muted)]">
            <button
              type="button"
              disabled={busy}
              onClick={() => actions.current?.onRetryMessage(message.id)}
              className="flex items-center gap-1 rounded-md px-2 py-1 font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)] disabled:opacity-40 cursor-pointer"
            >
              <RefreshCw className="size-4" />
              <span>{translate("按原消息重试")}</span>
            </button>
            <span>{translate("不会新增一条提问")}</span>
          </div>
        )}

        {/* Interactive LangChain RAG Document Citation Cards */}
        {isAssistant && citations.length > 0 && (
          <div className="@container/citations mt-2.5 w-full">
            <button
              ref={sourcesToggleRef}
              type="button"
              aria-expanded={sourcesExpanded}
              aria-controls={sourcesId}
              onClick={() => setSourcesView(sourcesExpanded ? 'collapsed' : 'preview')}
              className="flex min-h-8 w-full cursor-pointer items-center gap-1.5 rounded-lg px-1.5 text-left text-[11px] font-medium text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] pointer-coarse:min-h-11"
            >
              <Database className="size-3 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
              <span>{translate("原著依据（{count} 处引用）", { count: citations.length })}</span>
              <ChevronDown className={`size-3.5 shrink-0 motion-safe:transition-transform ${sourcesExpanded ? 'rotate-180' : ''}`} aria-hidden="true" />
            </button>
            <div id={sourcesId} className={sourcesExpanded ? 'mt-2 grid grid-cols-1 gap-2 @[30rem]/citations:grid-cols-2' : 'hidden'}>
              {visibleSources.map((hit, idx) => {
                const targetBook = bookMap.get(hit.bookId);
                return (
                  <div
                    key={`${hit.chunkId}:${idx}`}
                    className="flex min-w-0 flex-col justify-between rounded-xl bg-[var(--plip-paper)] p-2.5 transition hover:bg-[var(--plip-surface-hover)]"
                  >
                    <div>
                      <div className="flex items-center justify-between gap-1.5 text-[11px]">
                        <span className="truncate font-semibold text-[var(--plip-accent)]">
                          [{idx + 1}] 《{hit.bookTitle}》
                        </span>
                        <span className="shrink-0 rounded bg-[var(--plip-surface-muted)] px-1.5 py-0.5 text-[9.5px] text-[var(--plip-ink-muted)]">
                          {hit.matchMode === 'excerpt' ? translate("章节原文") : <>{hit.matchMode === 'hybrid'
                            ? translate("综合匹配")
                            : hit.matchMode === 'vector'
                            ? translate("相关匹配")
                            : translate("相关度")}{' '}
                          {Math.round(hit.score * 100)}%</>}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate text-[10.5px] text-[var(--plip-ink-muted)]">
                        {hit.chapterTitle}
                      </div>
                      <p className="mt-1 line-clamp-3 text-[11.5px] leading-relaxed text-[var(--plip-ink-soft)]">
                        {hit.snippet}
                      </p>
                    </div>
                    <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--plip-border)]/60 pt-1.5 text-[11px]">
                      {saveCitationAsNote && (
                        <button
                          type="button"
                          disabled={!targetBook || targetBook.isPrivate}
                          onClick={() => saveCitationAsNote(hit)}
                          className="inline-flex min-h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-accent)] cursor-pointer"
                        >
                          <BookmarkPlus className="size-4" />
                          <span>{translate("存为笔记")}</span>
                        </button>
                      )}
                      {targetBook && !targetBook.isPrivate && (
                        <button
                          type="button"
                          onClick={() => actions.current?.onOpenCitation(hit)}
                          className="inline-flex min-h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-[var(--plip-accent-soft)] px-2.5 font-semibold text-[var(--plip-accent)] hover:bg-[var(--plip-accent)] hover:text-white transition cursor-pointer"
                        >
                          <BookOpen className="size-4" />
                          <span>{translate("直达原文")}</span>
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {sourcesExpanded && citations.length > 6 && (
              <button
                type="button"
                aria-controls={sourcesId}
                onClick={() => {
                  if (allSources) sourcesToggleRef.current?.focus();
                  setSourcesView(allSources ? 'collapsed' : 'all');
                }}
                className="mt-2 cursor-pointer text-xs text-[var(--plip-accent)] hover:underline"
              >
                {allSources ? translate("收起出处") : translate("显示全部 {count} 处出处", { count: citations.length })}
              </button>
            )}
          </div>
        )}
      </div>
    </article>
  );
});
