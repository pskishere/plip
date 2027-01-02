import {
  Drawer,
  DrawerHeader,
  MessageSquare,
  MotionPresence,
  Search,
  Trash2,
  X,
} from '../../../core/plugins/hostSdk';
import type { AgentConversationRecord } from '../../../core/plugins/hostAiSdk';
import { formatHistoryTime } from './agentTabModel';
import { translate } from '../i18n';

export interface HistoryConversationGroup {
  title: string;
  items: AgentConversationRecord[];
}

export function AgentHistoryDrawer({
  open,
  conversationsCount,
  historyQuery,
  historyGroups,
  activeConversationId,
  confirmDeleteId,
  onClose,
  onChangeHistoryQuery,
  onOpenConversation,
  onConfirmDelete,
  onCancelDelete,
  onRequestDelete,
}: {
  open: boolean;
  conversationsCount: number;
  historyQuery: string;
  historyGroups: readonly HistoryConversationGroup[];
  activeConversationId: string | null;
  confirmDeleteId: string | null;
  onClose: () => void;
  onChangeHistoryQuery: (query: string) => void;
  onOpenConversation: (convId: string) => void;
  onConfirmDelete: (convId: string) => void;
  onCancelDelete: () => void;
  onRequestDelete: (convId: string) => void;
}) {
  return (
    <MotionPresence>
      {open && (
        <Drawer
          label={translate('历史对话')}
          width="sm:max-w-[380px]"
          mobileMaxHeight="max-h-[82dvh]"
          onClose={onClose}
        >
          <DrawerHeader
            title={translate('历史对话')}
            icon={<MessageSquare className="size-4 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />}
            onClose={onClose}
          />
          <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden px-4 pb-4 pt-3 sm:px-4.5">
            <div className="flex shrink-0 items-center gap-2">
              <div data-compact="true" className="plip-search-bar relative flex min-w-0 flex-1 items-center rounded-full">
                <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                <input
                  type="search"
                  enterKeyHint="search"
                  value={historyQuery}
                  onChange={(e) => onChangeHistoryQuery(e.target.value)}
                  placeholder={translate('搜索对话标题…')}
                  aria-label={translate('搜索历史对话')}
                  className="h-full w-full appearance-none bg-transparent pl-8 pr-7 text-xs text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)] [&::-webkit-search-cancel-button]:appearance-none"
                />
                {historyQuery && (
                  <button
                    type="button"
                    onClick={() => onChangeHistoryQuery('')}
                    aria-label={translate('清空搜索')}
                    className="plip-close-button plip-close-clear absolute right-1.5 grid shrink-0 place-items-center cursor-pointer"
                  >
                    <X aria-hidden="true" />
                  </button>
                )}
              </div>
              {conversationsCount > 0 && (
                <span className="shrink-0 text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                  {translate('共 {count} 个对话', { count: conversationsCount })}
                </span>
              )}
            </div>

            <div data-keyboard-scroll="" className="min-w-0 flex-1 space-y-3.5 overflow-y-auto overflow-x-hidden pr-0.5">
              {historyGroups.length === 0 ? (
                <div className="py-16 text-center text-xs text-[var(--plip-ink-muted)]">
                  {historyQuery ? translate('没有匹配的历史对话') : translate('还没有历史对话记录')}
                </div>
              ) : (
                historyGroups.map((group) => (
                  <div key={group.title}>
                    <h3 className="mb-1.5 px-2 text-[11px] font-medium text-[var(--plip-ink-muted)]">
                      {group.title}
                    </h3>
                    <ul className="space-y-1">
                      {group.items.map((item) => {
                        const isCurrent = item.id === activeConversationId;
                        return (
                          <li
                            key={item.id}
                            className={`group flex items-center rounded-xl transition-colors ${
                              isCurrent
                                ? 'bg-[var(--plip-accent-soft)]'
                                : 'hover:bg-[var(--plip-surface-hover)]'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => onOpenConversation(item.id)}
                              className="flex min-w-0 flex-1 items-center gap-2.5 px-2.5 py-2 text-left cursor-pointer"
                            >
                              <MessageSquare
                                className={`h-4 w-4 shrink-0 ${
                                  isCurrent ? 'text-[var(--plip-accent)]' : 'text-[var(--plip-ink-muted)]'
                                }`}
                              />
                              <span className="min-w-0 flex-1">
                                <strong
                                  className={`block line-clamp-2 text-[13px] leading-snug font-medium [overflow-wrap:anywhere] ${
                                    isCurrent ? 'text-[var(--plip-accent)]' : 'text-[var(--plip-ink)]'
                                  }`}
                                >
                                  {item.title || translate('新对话')}
                                </strong>
                                <small className="block break-words text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                                  {formatHistoryTime(item.updatedAt)} · {translate('{count} 条消息', { count: item.messages.length })}
                                </small>
                              </span>
                            </button>

                            {confirmDeleteId === item.id ? (
                              <div className="flex shrink-0 items-center gap-1 pr-2">
                                <button
                                  type="button"
                                  onClick={() => onConfirmDelete(item.id)}
                                  data-variant="danger"
                                  data-size="xs"
                                  className="plip-btn plip-press-control plip-nav-hit relative whitespace-nowrap"
                                >
                                  {translate('删除')}
                                </button>
                                <button
                                  type="button"
                                  onClick={onCancelDelete}
                                  data-variant="ghost"
                                  data-size="xs"
                                  className="plip-btn plip-press-control plip-nav-hit relative whitespace-nowrap"
                                >
                                  {translate('取消')}
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                onClick={() => onRequestDelete(item.id)}
                                aria-label={translate('删除对话 {title}', { title: item.title })}
                                className="plip-nav-hit relative mr-1.5 flex size-7 shrink-0 items-center justify-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-danger-soft)] hover:text-[var(--plip-danger)] pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100 pointer-fine:group-focus-within:opacity-100 cursor-pointer"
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
          </div>
        </Drawer>
      )}
    </MotionPresence>
  );
}
