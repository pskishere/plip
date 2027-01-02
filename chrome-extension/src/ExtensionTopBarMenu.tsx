import { useRef, useState } from 'react';
import { PopoverPresence } from '../../src/components/common/MotionPresence';
import {
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  History,
  Layers,
  MoreHorizontal,
  Palette,
  RefreshCw,
  Settings2,
  Sparkles,
} from '../../src/components/icons/IconfontIcons';
import { useOutsideDismiss } from '../../src/hooks/useOutsideDismiss';
import { triggerHaptic } from '../../src/lib/native/haptics';
import type { WebCapturePagination } from '../../src/lib/web/webTypes';
import { extText } from './extI18n';
import type { ExtensionDisplayMode } from './protocol';

interface ExtensionTopBarMenuProps {
  displayMode: ExtensionDisplayMode;
  hasSelection: boolean;
  selectionOnly: boolean;
  refreshing: boolean;
  pagination?: WebCapturePagination;
  historyCount: number;
  onToggleSelectionMode: () => void;
  onStartPicker: () => void;
  onRefresh: () => void;
  onCopyMarkdown: () => void;
  onOpenInTab: () => void;
  onNavigatePage: (url: string) => void;
  onOpenHistory: () => void;
  onOpenPreferences: () => void;
  onOpenAiSettings: () => void;
}

export function ExtensionTopBarMenu({
  displayMode,
  hasSelection,
  selectionOnly,
  refreshing,
  pagination,
  historyCount,
  onToggleSelectionMode,
  onStartPicker,
  onRefresh,
  onCopyMarkdown,
  onOpenInTab,
  onNavigatePage,
  onOpenHistory,
  onOpenPreferences,
  onOpenAiSettings,
}: ExtensionTopBarMenuProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useOutsideDismiss({
    open: menuOpen,
    onDismiss: () => setMenuOpen(false),
    isInside: (target) =>
      Boolean(menuRef.current?.contains(target) || triggerRef.current?.contains(target)),
  });

  const runAndClose = (fn: () => void) => {
    setMenuOpen(false);
    triggerHaptic('selection');
    fn();
  };

  return (
    <div className="relative flex items-center gap-1 sm:gap-1.5">
      {hasSelection && (
        <button
          type="button"
          onClick={() => {
            triggerHaptic('selection');
            onToggleSelectionMode();
          }}
          title={selectionOnly ? extText('切换为完整正文') : extText('仅看选区')}
          className={`plip-press-control plip-nav-hit relative inline-flex h-8 page-desktop:h-[30px] shrink-0 cursor-pointer items-center gap-1.5 page-desktop:gap-1 rounded-[var(--plip-control-radius-md)] px-2.5 text-[12.5px] page-desktop:text-xs font-medium transition ${
            selectionOnly
              ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft-solid-hover)]'
              : 'bg-[var(--plip-btn-secondary-bg)] text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]'
          }`}
        >
          <Sparkles aria-hidden="true" className="size-3.5" />
          <span>{selectionOnly ? extText('看全文') : extText('仅看选区')}</span>
        </button>
      )}

      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        aria-label={extText('更多操作')}
        title={extText('更多操作')}
        onClick={() => {
          triggerHaptic('selection');
          setMenuOpen((prev) => !prev);
        }}
        className={`plip-press-control plip-nav-hit relative inline-flex size-8 page-desktop:size-[30px] shrink-0 cursor-pointer items-center justify-center rounded-[var(--plip-control-radius-md)] transition ${
          menuOpen
            ? 'bg-[var(--plip-accent-soft-solid)] text-[var(--plip-accent)]'
            : 'bg-[var(--plip-btn-secondary-bg)] text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]'
        }`}
      >
        <MoreHorizontal aria-hidden="true" className="size-4" />
      </button>

      <PopoverPresence>
        {menuOpen && (
          <div
            ref={menuRef}
            role="menu"
            aria-label={extText('更多操作')}
            style={{ '--plip-popover-origin': '100% 0%', '--plip-popover-offset': '-6px' } as React.CSSProperties}
            className="plip-menu plip-eink-card absolute right-0 top-[calc(100%+8px)] z-[var(--plip-z-popover)] w-[212px]"
          >
            {displayMode === 'overlay' && (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => runAndClose(onStartPicker)}
                  className="plip-menu-item"
                >
                  <span className="plip-menu-slot" aria-hidden="true">
                    <Layers className="size-3.5" />
                  </span>
                  <span className="truncate">{extText('点选区域')}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={refreshing}
                  onClick={() => runAndClose(onRefresh)}
                  className="plip-menu-item disabled:opacity-45"
                >
                  <span className="plip-menu-slot" aria-hidden="true">
                    <RefreshCw className={`size-3.5 ${refreshing ? 'motion-safe:animate-spin' : ''}`} />
                  </span>
                  <span className="truncate">{extText('重新提取')}</span>
                </button>
              </>
            )}

            <button
              type="button"
              role="menuitem"
              onClick={() => runAndClose(onCopyMarkdown)}
              className="plip-menu-item"
            >
              <span className="plip-menu-slot" aria-hidden="true">
                <Copy className="size-3.5" />
              </span>
              <span className="truncate">{extText('复制全文 Markdown')}</span>
            </button>

            {displayMode === 'overlay' && (
              <button
                type="button"
                role="menuitem"
                onClick={() => runAndClose(onOpenInTab)}
                className="plip-menu-item"
              >
                <span className="plip-menu-slot" aria-hidden="true">
                  <ExternalLink className="size-3.5" />
                </span>
                <span className="truncate">{extText('在新标签页阅读')}</span>
              </button>
            )}

            {(pagination?.prevUrl || pagination?.nextUrl) && (
              <>
                <hr className="plip-menu-sep" />
                {pagination.prevUrl && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => runAndClose(() => onNavigatePage(pagination.prevUrl!))}
                    className="plip-menu-item"
                  >
                    <span className="plip-menu-slot" aria-hidden="true">
                      <ChevronLeft className="size-3.5" />
                    </span>
                    <span className="truncate">{extText('上一篇')}</span>
                  </button>
                )}
                {pagination.nextUrl && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => runAndClose(() => onNavigatePage(pagination.nextUrl!))}
                    className="plip-menu-item"
                  >
                    <span className="plip-menu-slot" aria-hidden="true">
                      <ChevronRight className="size-3.5" />
                    </span>
                    <span className="truncate">{extText('下一篇')}</span>
                  </button>
                )}
              </>
            )}

            <hr className="plip-menu-sep" />

            <button
              type="button"
              role="menuitem"
              onClick={() => runAndClose(onOpenHistory)}
              className="plip-menu-item justify-between"
            >
              <span className="flex min-w-0 items-center gap-[7px]">
                <span className="plip-menu-slot" aria-hidden="true">
                  <History className="size-3.5" />
                </span>
                <span className="truncate">{extText('阅读与笔记记录')}</span>
              </span>
              {historyCount > 0 && (
                <span className="shrink-0 text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                  {historyCount}
                </span>
              )}
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => runAndClose(onOpenPreferences)}
              className="plip-menu-item"
            >
              <span className="plip-menu-slot" aria-hidden="true">
                <Palette className="size-3.5" />
              </span>
              <span className="truncate">{extText('外观与偏好')}</span>
            </button>

            <button
              type="button"
              role="menuitem"
              onClick={() => runAndClose(onOpenAiSettings)}
              className="plip-menu-item"
            >
              <span className="plip-menu-slot" aria-hidden="true">
                <Settings2 className="size-3.5" />
              </span>
              <span className="truncate">{extText('AI 翻译设置')}</span>
            </button>
          </div>
        )}
      </PopoverPresence>
    </div>
  );
}
