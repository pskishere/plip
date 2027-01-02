import {
  Badge,
  BookOpen,
  BookmarkPlus,
  Bot,
  CheckCircle2,
  ChevronDown,
  Copy,
  Database,
  ExternalLink,
  formatDate,
  Globe,
  isSafePublicHttpsUrl,
  openExternalUrl,
  Pencil,
  RefreshCw,
  useLocale,
  UserRound,
  type PlipUiAction,
} from '../../../core/plugins/hostSdk';
import { translate } from '../i18n';
import { memo, useCallback, useId, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import type { AgentMessage, AgentToolStep, BookMeta, RagSearchResult } from '../../../types/book';
import { AgentExecutionTimeline } from './AgentExecutionTimeline';
import { AgentMessageMarkdown } from './AgentMessageMarkdown';
import { computeFoldedMarkdownPreview } from './agentMarkdownUtils';

const EMPTY_CITATIONS: readonly RagSearchResult[] = [];
const EMPTY_WEB_SOURCES: readonly NonNullable<AgentMessage['webSources']>[number][] = [];
const EMPTY_STEPS: AgentToolStep[] = [];
const EMPTY_ACTIONS: readonly string[] = [];

const DEFERRED_MESSAGE_STYLE: CSSProperties = {
  contentVisibility: 'auto',
  containIntrinsicSize: 'auto none auto 160px',
};

export interface AgentMessageActions {
  onCopy: (content: string) => void;
  onBeginEdit: (messageId: string) => void;
  onRetryMessage: (messageId: string) => void;
  onOpenCitation: (hit: RagSearchResult) => void;
  onOpenUrl?: (url: string) => void;
  onSaveCitationAsNote?: (hit: RagSearchResult) => void;
  onSendPrompt?: (prompt: string) => void;
}

interface AgentConversationMessageProps {
  message: AgentMessage;
  bookMap: Map<string, BookMeta>;
  busy?: boolean;
  showAvatar: boolean;
  actions: RefObject<AgentMessageActions | null>;
  onSaveCitationAsNote?: (hit: RagSearchResult) => void;
  executionActive?: boolean;
  onTimelineCollapsed?: () => void;
  isError?: boolean;
  deferred?: boolean;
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
  busy = false,
  showAvatar,
  actions,
  onSaveCitationAsNote,
  executionActive = false,
  onTimelineCollapsed,
  isError = false,
  deferred = false,
}: AgentConversationMessageProps) {
  const saveCitationAsNote = onSaveCitationAsNote ?? actions.current?.onSaveCitationAsNote;
  const locale = useLocale();
  const [sourcesView, setSourcesView] = useState<'collapsed' | 'preview' | 'all'>('collapsed');
  const [webSourcesView, setWebSourcesView] = useState<'collapsed' | 'preview' | 'all'>('collapsed');
  const sourcesId = useId();
  const webSourcesId = useId();
  const sourcesToggleRef = useRef<HTMLButtonElement>(null);
  const webSourcesToggleRef = useRef<HTMLButtonElement>(null);
  const [fullReply, setFullReply] = useState(false);
  const isAssistant = message.role === 'assistant';
  const citations = message.citations ?? EMPTY_CITATIONS;
  const webSources = message.webSources ?? EMPTY_WEB_SOURCES;
  const hasCitations = citations.length > 0;
  const hasWebSources = webSources.length > 0;
  const sourcesExpanded = sourcesView !== 'collapsed';
  const allSources = sourcesView === 'all';
  const visibleSources = sourcesExpanded ? (allSources ? citations : citations.slice(0, 6)) : [];
  const webSourcesExpanded = webSourcesView !== 'collapsed';
  const allWebSources = webSourcesView === 'all';
  const visibleWebSources = webSourcesExpanded ? (allWebSources ? webSources : webSources.slice(0, 6)) : [];
  const steps = message.steps ?? EMPTY_STEPS;
  const actionsTaken = message.actionsTaken ?? EMPTY_ACTIONS;

  const shouldComputeFold = isAssistant && (citations.length > 0 || webSources.length > 0);
  const foldPreview = useMemo(
    () =>
      shouldComputeFold
        ? computeFoldedMarkdownPreview(message.content)
        : { folded: false, preview: message.content },
    [shouldComputeFold, message.content],
  );
  const shouldFold = foldPreview.folded;
  const displayedContent = shouldFold && !fullReply ? foldPreview.preview : message.content;

  const handleOpenLink = useCallback(
    (url: string) => {
      if (!isSafePublicHttpsUrl(url)) return;
      if (actions.current?.onOpenUrl) {
        actions.current.onOpenUrl(url);
      } else {
        void openExternalUrl(url).catch(() => {});
      }
    },
    [actions],
  );

  const handleUiAction = useCallback(
    (action: PlipUiAction) => {
      switch (action.type) {
        case 'jump_citation': {
          const hit = citations[action.refIndex - 1];
          if (!hit) return;
          const targetBook = bookMap.get(hit.bookId);
          if (targetBook && targetBook.isPrivate) return;
          actions.current?.onOpenCitation(hit);
          return;
        }
        case 'copy_text':
          actions.current?.onCopy(action.text);
          return;
        case 'open_url':
          handleOpenLink(action.url);
          return;
        case 'send_prompt':
          if (actions.current?.onSendPrompt) {
            actions.current.onSendPrompt(action.prompt);
          } else {
            actions.current?.onCopy(action.prompt);
          }
          return;
      }
    },
    [actions, bookMap, citations, handleOpenLink],
  );

  const renderCitationCallback = useCallback(
    (index: number) => {
      void locale;
      const hit = citations[index - 1];
      const book = hit && bookMap.get(hit.bookId);
      if (!book || book.isPrivate) return undefined;
      return (
        <button
          type="button"
          aria-label={translate("查看出处 {index}", { index })}
          title={`${hit.bookTitle} · ${hit.chapterTitle}`}
          onClick={() => actions.current?.onOpenCitation(hit)}
          className="rounded px-0.5 font-semibold text-[var(--plip-accent)] hover:underline cursor-pointer"
        >
          [{index}]
        </button>
      );
    },
    [actions, bookMap, citations, locale],
  );

  const renderWebCitationCallback = useCallback(
    (index: number) => {
      void locale;
      const source = webSources[index - 1];
      if (!source?.url) return undefined;
      return (
        <button
          type="button"
          aria-label={translate("打开联网来源 {index}", { index })}
          title={`${source.siteName ? `${source.siteName} · ` : ''}${source.title}`}
          onClick={() => handleOpenLink(source.url)}
          className="rounded px-0.5 font-semibold text-[var(--plip-accent)] hover:underline cursor-pointer"
        >
          [W{index}]
        </button>
      );
    },
    [handleOpenLink, locale, webSources],
  );

  return (
    <article
      aria-label={isAssistant ? translate("AI 消息") : translate("你的消息")}
      style={deferred ? DEFERRED_MESSAGE_STYLE : undefined}
      className={`flex w-full items-start gap-2.5 min-w-0 ${isAssistant ? '' : 'flex-row-reverse'}`}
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
              className="plip-nav-hit relative rounded p-0.5 text-[var(--plip-ink-muted)] opacity-65 transition hover:opacity-100 hover:text-[var(--plip-ink)] cursor-pointer"
            >
              <Copy className="size-3" />
            </button>
          )}
        </header>

        {/* LangChain Execution Timeline */}
        {isAssistant && steps.length > 0 && (
          <AgentExecutionTimeline
            messageId={message.id}
            steps={steps}
            active={executionActive}
            onCollapsed={onTimelineCollapsed}
          />
        )}

        {/* Executed Real App Action Confirmations */}
        {isAssistant && actionsTaken.length > 0 && (
          <div className="mb-2 flex flex-col gap-1.5">
            {actionsTaken.map((act, idx) => (
              <div
                key={idx}
                className="flex max-w-full items-start gap-2 rounded-xl bg-[var(--plip-success-soft)] px-3 py-2 text-[12px] font-medium leading-[1.45] text-[var(--plip-success-ink)]"
              >
                <CheckCircle2 className="mt-[2.5px] size-3.5 shrink-0 text-[var(--plip-success)]" aria-hidden="true" />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{act}</span>
              </div>
            ))}
          </div>
        )}

        {/* Main Message Bubble */}
        {(message.content || message.imageDataUrl) && (
          <div
            className={`min-w-0 max-w-full overflow-hidden rounded-xl px-3.5 py-2.5 ${
              isError
                ? 'plip-eink-card w-full bg-[var(--plip-danger-soft)] text-[var(--plip-danger)]'
                : isAssistant
                ? 'plip-eink-card w-full select-text bg-[var(--plip-card-bg)] text-[var(--plip-ink)] shadow-[var(--plip-settings-card-shadow)]'
                : 'w-fit select-text max-w-[90%] bg-[var(--plip-accent-soft)] text-[var(--plip-ink)]'
            }`}
          >
            {!isAssistant && message.imageDataUrl && (
              <img
                src={message.imageDataUrl}
                alt={translate("附带图片")}
                className="mb-2 max-h-48 w-auto max-w-full rounded-lg shadow-[var(--plip-elev-ctrl)] object-contain"
              />
            )}
            {isAssistant ? (
              <>
                <AgentMessageMarkdown
                  content={displayedContent}
                  onUiAction={handleUiAction}
                  onOpenUrl={handleOpenLink}
                  renderCitation={hasCitations ? renderCitationCallback : undefined}
                  renderWebCitation={hasWebSources ? renderWebCitationCallback : undefined}
                />
                {shouldFold && (
                  <button
                    type="button"
                    aria-expanded={fullReply}
                    onClick={() => setFullReply((v) => !v)}
                    className="mt-2 inline-flex cursor-pointer items-center gap-1 text-xs font-medium text-[var(--plip-accent)] hover:underline"
                  >
                    <span>{fullReply ? translate("收起完整回复") : translate("查看完整回复")}</span>
                    <span className="plip-collapse-chev !text-current" aria-hidden="true">
                      <ChevronDown className="size-3" />
                    </span>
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
              className="plip-nav-hit relative flex items-center gap-1 rounded px-1.5 py-0.5 text-[11.5px] text-[var(--plip-ink-muted)] transition-colors hover:text-[var(--plip-ink)] disabled:opacity-40 group-data-[running=true]/thread:pointer-events-none group-data-[running=true]/thread:opacity-40 cursor-pointer"
            >
              <Pencil className="size-3" />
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
              data-variant="ghost"
              data-size="sm"
              className="plip-btn plip-press-control plip-nav-hit relative text-[var(--plip-accent)] enabled:hover:text-[var(--plip-accent)] group-data-[running=true]/thread:pointer-events-none group-data-[running=true]/thread:opacity-40"
            >
              <RefreshCw className="size-3" />
              <span>{translate("按原消息重试")}</span>
            </button>
            <span>{translate("不会新增一条提问")}</span>
          </div>
        )}

        {/* Interactive LangChain RAG Document Citation Cards — V3 Morphology D */}
        {isAssistant && citations.length > 0 && (
          <div
            data-open={sourcesExpanded ? 'true' : undefined}
            className="plip-trace-box @container/citations mt-2.5 w-full"
          >
            <button
              ref={sourcesToggleRef}
              type="button"
              aria-expanded={sourcesExpanded}
              aria-controls={sourcesId}
              onClick={() => setSourcesView(sourcesExpanded ? 'collapsed' : 'preview')}
              className="plip-collapse-trigger plip-trace-head plip-nav-hit relative"
            >
              <span className="flex min-w-0 items-center gap-1.5 font-medium">
                <Database className="size-3.5 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                <span className="[overflow-wrap:anywhere]">{translate("原著依据（{count} 处引用）", { count: citations.length })}</span>
              </span>
              <span className="plip-collapse-chev" aria-hidden="true">
                <ChevronDown className="size-3.5" />
              </span>
            </button>
            <div
              id={sourcesId}
              data-open={sourcesExpanded ? 'true' : undefined}
              inert={!sourcesExpanded || undefined}
              className="plip-collapse-body"
            >
              <div className="plip-collapse-inner">
                <div className="px-2.5 pb-2.5 pt-1">
                  <div className="grid grid-cols-1 gap-2 @[30rem]/citations:grid-cols-2">
                    {visibleSources.map((hit, idx) => {
                      const targetBook = bookMap.get(hit.bookId);
                      return (
                        <div
                          key={`${hit.chunkId}:${idx}`}
                          className="flex min-w-0 flex-col justify-between rounded-xl bg-[var(--plip-ctrl-fill)] p-2.5 transition-colors hover:bg-[var(--plip-surface-hover)]"
                        >
                          <div>
                            <div className="flex flex-wrap items-baseline justify-between gap-1.5 text-[11px]">
                              <span className="font-semibold text-[var(--plip-accent)] [overflow-wrap:anywhere]">
                                [{idx + 1}] 《{hit.bookTitle}》
                              </span>
                              <Badge tone="neutral" size="sm" className="shrink-0 font-normal text-[var(--plip-ink-soft)]">
                                {hit.matchMode === 'excerpt' ? translate("章节原文") : <>{hit.matchMode === 'hybrid'
                                  ? translate("综合匹配")
                                  : hit.matchMode === 'vector'
                                  ? translate("相关匹配")
                                  : translate("相关度")}{' '}
                                {Math.round(hit.score * 100)}%</>}
                              </Badge>
                            </div>
                            <div className="mt-0.5 text-[11px] leading-snug text-[var(--plip-ink-muted)] [overflow-wrap:anywhere]">
                              {hit.chapterTitle}
                            </div>
                            <p className="mt-1 line-clamp-3 text-[11.5px] leading-relaxed text-[var(--plip-ink-soft)]">
                              {hit.snippet}
                            </p>
                          </div>
                          <div className="mt-2 flex flex-wrap items-center justify-end gap-1.5 pt-1 text-[11px]">
                            {saveCitationAsNote && (
                              <button
                                type="button"
                                disabled={!targetBook || targetBook.isPrivate}
                                onClick={() => saveCitationAsNote(hit)}
                                data-variant="ghost"
                                data-size="xs"
                                className="plip-btn plip-press-control plip-nav-hit relative whitespace-nowrap enabled:hover:text-[var(--plip-accent)]"
                              >
                                <BookmarkPlus className="size-3" />
                                <span>{translate("存为笔记")}</span>
                              </button>
                            )}
                            {targetBook && !targetBook.isPrivate && (
                              <button
                                type="button"
                                onClick={() => actions.current?.onOpenCitation(hit)}
                                data-variant="soft"
                                data-size="xs"
                                className="plip-btn plip-press-control plip-nav-hit relative whitespace-nowrap"
                              >
                                <BookOpen className="size-3" />
                                <span>{translate("直达原文")}</span>
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                  {citations.length > 6 && (
                    <button
                      type="button"
                      aria-controls={sourcesId}
                      onClick={() => {
                        if (allSources) sourcesToggleRef.current?.focus();
                        setSourcesView(allSources ? 'collapsed' : 'all');
                      }}
                      className="mt-2 cursor-pointer text-xs font-medium text-[var(--plip-accent)] hover:underline"
                    >
                      {allSources ? translate("收起出处") : translate("显示全部 {count} 处出处", { count: citations.length })}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Interactive Web Source Cards — V3 Morphology D */}
        {isAssistant && webSources.length > 0 && (
          <div
            data-open={webSourcesExpanded ? 'true' : undefined}
            className="plip-trace-box @container/web-sources mt-2 w-full"
          >
            <button
              ref={webSourcesToggleRef}
              type="button"
              aria-expanded={webSourcesExpanded}
              aria-controls={webSourcesId}
              onClick={() => setWebSourcesView(webSourcesExpanded ? 'collapsed' : 'preview')}
              className="plip-collapse-trigger plip-trace-head plip-nav-hit relative"
            >
              <span className="flex min-w-0 items-center gap-1.5 font-medium">
                <Globe className="size-3.5 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                <span className="[overflow-wrap:anywhere]">{translate("联网来源（{count} 处）", { count: webSources.length })}</span>
              </span>
              <span className="plip-collapse-chev" aria-hidden="true">
                <ChevronDown className="size-3.5" />
              </span>
            </button>
            <div
              id={webSourcesId}
              data-open={webSourcesExpanded ? 'true' : undefined}
              inert={!webSourcesExpanded || undefined}
              className="plip-collapse-body"
            >
              <div className="plip-collapse-inner">
                <div className="px-2.5 pb-2.5 pt-1">
                  <div className="grid grid-cols-1 gap-2 @[30rem]/web-sources:grid-cols-2">
                    {visibleWebSources.map((source, idx) => (
                      <div
                        key={`${source.url}:${idx}`}
                        className="flex min-w-0 flex-col justify-between rounded-xl bg-[var(--plip-ctrl-fill)] p-2.5 transition-colors hover:bg-[var(--plip-surface-hover)]"
                      >
                        <div>
                          <div className="flex flex-wrap items-baseline justify-between gap-1.5 text-[11px]">
                            <span className="font-semibold text-[var(--plip-accent)] [overflow-wrap:anywhere]">
                              [W{idx + 1}] {source.siteName || source.url}
                            </span>
                            {source.fetched && (
                              <Badge tone="accent" size="sm" className="shrink-0 font-normal">
                                {translate("已精读")}
                              </Badge>
                            )}
                          </div>
                          <div className="mt-0.5 line-clamp-2 text-[12px] font-medium text-[var(--plip-ink)]">
                            {source.title}
                          </div>
                          {source.snippet && (
                            <p className="mt-1 line-clamp-3 text-[11.5px] leading-relaxed text-[var(--plip-ink-soft)]">
                              {source.snippet}
                            </p>
                          )}
                        </div>
                        <div className="mt-2 flex items-center justify-between gap-1.5 pt-1 text-[11px]">
                          <span className="break-words text-[11px] text-[var(--plip-ink-muted)]">
                            {source.publishedAt || source.siteName || ''}
                          </span>
                          <button
                            type="button"
                            onClick={() => handleOpenLink(source.url)}
                            data-variant="soft"
                            data-size="xs"
                            className="plip-btn plip-press-control plip-nav-hit relative whitespace-nowrap"
                          >
                            <ExternalLink className="size-3" />
                            <span>{translate("打开网页")}</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                  {webSources.length > 6 && (
                    <button
                      type="button"
                      aria-controls={webSourcesId}
                      onClick={() => {
                        if (allWebSources) webSourcesToggleRef.current?.focus();
                        setWebSourcesView(allWebSources ? 'collapsed' : 'all');
                      }}
                      className="mt-2 cursor-pointer text-xs font-medium text-[var(--plip-accent)] hover:underline"
                    >
                      {allWebSources ? translate("收起来源") : translate("显示全部 {count} 处来源", { count: webSources.length })}
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </article>
  );
});
