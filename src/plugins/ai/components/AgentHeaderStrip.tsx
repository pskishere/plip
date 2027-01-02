import type React from 'react';
import {
  Bot,
  DrawerCloseButton,
  Loader2,
  Maximize2,
  MessageSquare,
  Minimize2,
  Plus,
  X,
  hasMacOverlayTitlebar,
} from '../../../core/plugins/hostSdk';
import {
  chatModelName,
  type AgentConversationRecord,
} from '../../../core/plugins/hostAiSdk';
import type { AiSettings } from '../../../types/book';
import { translate } from '../i18n';

export interface AgentHeaderTabItem {
  key: string;
  conversationId: string | null;
  running: boolean;
  unread: boolean;
}

export function AgentHeaderStrip({
  headerWrapRef,
  embedded,
  compactWindow,
  expanded,
  chatReady,
  aiSettings,
  historyOpen,
  conversationTabs,
  tabs,
  activeTabKey,
  conversations,
  onStartDrag,
  onOpenAiSettings,
  onToggleHistory,
  onNewTab,
  onToggleExpand,
  onClose,
  onActivateTab,
  onCloseTab,
}: {
  headerWrapRef: React.RefObject<HTMLDivElement | null>;
  embedded: boolean;
  compactWindow: boolean;
  expanded: boolean;
  chatReady: boolean;
  aiSettings: AiSettings;
  historyOpen: boolean;
  conversationTabs: boolean;
  tabs: readonly AgentHeaderTabItem[];
  activeTabKey: string;
  conversations: readonly AgentConversationRecord[];
  onStartDrag: (event: React.PointerEvent) => void;
  onOpenAiSettings: () => void;
  onToggleHistory: () => void;
  onNewTab: () => void;
  onToggleExpand: () => void;
  onClose: () => void;
  onActivateTab: (key: string) => void;
  onCloseTab: (key: string) => void;
}) {
  return (
    <div
      ref={headerWrapRef}
      className={`relative z-10 shrink-0 ${embedded ? 'plip-sticky-header pt-0.5 page-desktop:pt-3' : 'bg-[var(--plip-surface)]'}`}
    >
      <header
        data-tauri-drag-region={embedded ? '' : undefined}
        onPointerDown={embedded ? undefined : onStartDrag}
        className={`flex shrink-0 items-center gap-2 select-none ${
          embedded
            ? 'plip-page-gutter pb-2 page-desktop:pb-2.5'
            : compactWindow
            ? hasMacOverlayTitlebar()
              ? 'px-4 sm:px-5 pt-[max(12px,calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+6px))] pointer-fine:pt-9 pb-2.5'
              : 'px-4 sm:px-5 pt-[max(10px,calc(var(--plip-top-inset,env(safe-area-inset-top,0px))+6px))] pb-2.5'
            : 'px-4 sm:px-5 py-3 cursor-grab active:cursor-grabbing'
        }`}
      >
        <div className={`flex min-w-0 items-center gap-2 ${embedded ? 'min-h-8 page-desktop:min-h-[var(--plip-control-h-lg)]' : 'min-h-7'}`}>
          {!embedded && <Bot className="h-5 w-5 shrink-0 text-[var(--plip-accent)]" />}
          <h2
            className={
              embedded
                ? 'shrink-0 text-[16px] leading-6 font-semibold tracking-[-0.015em]'
                : 'shrink-0 text-[15px] font-semibold tracking-tight'
            }
          >
            {translate('AI')}
          </h2>
          <span aria-hidden="true" className="shrink-0 text-[var(--plip-ink-muted)]/45 select-none">
            ·
          </span>
          <button
            type="button"
            onClick={onOpenAiSettings}
            title={chatReady ? `${chatModelName(aiSettings)} · ${translate('AI 设置')}` : translate('AI 设置')}
            className={`plip-nav-hit relative inline-flex max-w-[min(45vw,280px)] min-w-0 cursor-pointer items-center bg-transparent p-0 text-[12px] leading-5 transition-colors ${
              chatReady
                ? 'font-normal text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink)]'
                : 'font-medium text-[var(--plip-accent)] hover:opacity-80'
            }`}
          >
            <span className="truncate">{chatReady ? chatModelName(aiSettings) : translate('配置对话模型')}</span>
          </button>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-2 sm:gap-1.5">
          <button
            type="button"
            onClick={onToggleHistory}
            aria-label={translate('历史对话')}
            aria-expanded={historyOpen}
            data-variant="soft"
            data-size="sm"
            className={`plip-btn plip-press-control plip-nav-hit relative max-sm:w-[var(--plip-control-h-sm)] max-sm:px-0 ${
              historyOpen ? 'ring-1 ring-[var(--plip-accent)]/35' : ''
            }`}
          >
            <MessageSquare className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="hidden sm:inline">{translate('历史记录')}</span>
          </button>

          <button
            type="button"
            onClick={onNewTab}
            aria-label={translate('新对话')}
            data-variant="soft"
            data-size="sm"
            className="plip-btn plip-press-control plip-nav-hit relative"
          >
            <Plus className="size-3.5 shrink-0" aria-hidden="true" />
            <span>{translate('新对话')}</span>
          </button>

          {!embedded && !compactWindow && (
            <button
              type="button"
              onClick={onToggleExpand}
              aria-label={expanded ? translate('收起宽屏对话') : translate('展开宽屏对话')}
              title={expanded ? translate('收起宽屏') : translate('宽屏展开')}
              className="plip-nav-hit relative grid size-7 place-items-center rounded-full text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] cursor-pointer"
            >
              {expanded ? <Minimize2 className="h-3.5 w-3.5" /> : <Maximize2 className="h-3.5 w-3.5" />}
            </button>
          )}

          {!embedded && <DrawerCloseButton onClose={onClose} />}
        </div>
      </header>

      {/* Multi-Tab Conversation Strip (auto-appears when 2+ tabs or active chat) */}
      {conversationTabs && (
        <div className={embedded ? 'plip-page-gutter' : 'px-4 sm:px-5'}>
          <div
            role="tablist"
            aria-label={translate('已打开的 AI 对话')}
            className="plip-tab-scrollbar flex items-center gap-1.5 overflow-x-auto pt-0.5 pb-2 select-none"
          >
            {tabs.map((tab, idx) => {
              const conv = tab.conversationId
                ? conversations.find((c) => c.id === tab.conversationId)
                : null;
              const title = conv?.title || translate('新对话');
              const isActive = tab.key === activeTabKey;
              return (
                <div
                  key={tab.key}
                  className={`plip-eink-card flex shrink-0 items-center min-w-0 max-w-[192px] rounded-full transition ${
                    isActive
                      ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)] font-medium'
                      : 'bg-[var(--plip-btn-secondary-bg)] text-[var(--plip-ink-muted)] shadow-[var(--plip-btn-secondary-shadow)] hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)]'
                  }`}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-selected={isActive}
                    title={title}
                    onClick={() => onActivateTab(tab.key)}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowRight') {
                        e.preventDefault();
                        onActivateTab(tabs[(idx + 1) % tabs.length].key);
                      } else if (e.key === 'ArrowLeft') {
                        e.preventDefault();
                        onActivateTab(tabs[(idx - 1 + tabs.length) % tabs.length].key);
                      }
                    }}
                    className="flex min-w-0 flex-1 items-center gap-1.5 py-1.5 pl-2.5 pr-1 text-[12px] leading-4 cursor-pointer"
                  >
                    {tab.running ? (
                      <Loader2
                        role="status"
                        aria-label={translate('正在执行')}
                        className="size-3 shrink-0 motion-safe:animate-spin text-[var(--plip-accent)]"
                      />
                    ) : (
                      <MessageSquare className="size-3 shrink-0 opacity-75" />
                    )}
                    <span className="truncate">{title}</span>
                    {tab.unread ? (
                      <span
                        aria-label={translate('有新消息')}
                        className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--plip-accent)]"
                      />
                    ) : null}
                  </button>
                  <button
                    type="button"
                    onClick={() => onCloseTab(tab.key)}
                    aria-label={translate('关闭对话标签 {title}', { title })}
                    title={translate('关闭标签（保留历史记录）')}
                    className="plip-close-button plip-tab-close shrink-0 cursor-pointer text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
                  >
                    <X aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
