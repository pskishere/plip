import { localizeLabel, translate } from '../../lib/i18n';
import { memo, useLayoutEffect, useRef } from 'react';
import {
  BookOpen,
  Bot,
  Check,
  Copy,
  Maximize2,
  MessageSquarePlus,
  Trash2,
  Volume2,
} from '../icons/IconfontIcons';
import type { HighlightColor, HighlightStyle } from '../../types/book';
import { HIGHLIGHT_COLORS, HIGHLIGHT_STYLES } from '../../lib/annotations/highlightMarks';
import { readSafeAreaInsets } from '../../lib/foldable';
import { triggerHaptic } from '../../lib/native/haptics';
import { useMotionClosing } from '../common/MotionPresence';
import { useOutsideDismiss } from '../../hooks/useOutsideDismiss';
import {
  resolveSelectionActions,
  useRegisteredSelectionActions,
  type ReaderSelectionAction,
  type SelectionActionContext,
  type SelectionActionIcon,
} from '../../core/plugins/selectionActions';
import { useBuiltinPlugins } from '../../core/plugins/builtinPluginsContext';

export { HIGHLIGHT_COLORS, HIGHLIGHT_STYLES };

interface SelectionToolbarProps {
  rect: DOMRect;
  getLiveRect?: () => DOMRect | null;
  activeStyle: HighlightStyle;
  activeColor: HighlightColor;
  isEditingExisting: boolean;
  canSnapSentence?: boolean;
  onCopy: () => void;
  onApplyMark?: (style: HighlightStyle, color: HighlightColor) => void;
  onWriteThought?: () => void;
  onLookupWord: () => void;
  onAskAi?: () => void;
  onSpeakHere?: () => void;
  onSnapToSentence?: () => void;
  onDelete?: () => void;
  onDismiss?: () => void;
  /** Feature/privacy gate context forwarded to declarative plugin selection actions. */
  context?: SelectionActionContext;
  /** Optional extra selection actions contributed by plugins. */
  extraActions?: ReadonlyArray<ReaderSelectionAction<SelectionActionIcon>>;
}

function computeToolbarPosition(targetRect: DOMRect, toolbarWidth: number, toolbarHeight: number, caretSize: number) {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const safe = readSafeAreaInsets();
  const minLeft = safe.left + 8;
  const maxLeft = Math.max(minLeft, vw - safe.right - toolbarWidth - 8);
  const centerX = targetRect.left + targetRect.width / 2;
  const clampedLeft = Math.max(minLeft, Math.min(maxLeft, centerX - toolbarWidth / 2));
  const caretInset = caretSize * 1.5;
  const caretLeft = Math.max(caretInset, Math.min(toolbarWidth - caretInset, centerX - clampedLeft));

  const minTop = safe.top + 10;
  const maxTop = Math.max(minTop, vh - safe.bottom - toolbarHeight - 10);
  const minTopClearance = safe.top + toolbarHeight + 20;
  const canPlaceAbove = targetRect.top >= minTopClearance;
  const canPlaceBelow = targetRect.bottom + caretSize + toolbarHeight <= vh - safe.bottom - 10;
  const placeBelow = !canPlaceAbove && canPlaceBelow;
  const rawTop = placeBelow
    ? targetRect.bottom + caretSize
    : canPlaceAbove
      ? targetRect.top - toolbarHeight - caretSize
      : minTop;
  const top = Math.max(minTop, Math.min(maxTop, rawTop));
  const offscreen = targetRect.bottom < safe.top + 16 || targetRect.top > vh - safe.bottom - 12;

  return { clampedLeft, top, caretLeft, placeBelow, offscreen };
}

export const SelectionToolbar = memo(function SelectionToolbar({
  rect,
  getLiveRect,
  activeStyle,
  activeColor,
  isEditingExisting,
  canSnapSentence,
  onCopy,
  onApplyMark,
  onWriteThought,
  onLookupWord,
  onAskAi,
  onSpeakHere,
  onSnapToSentence,
  onDelete,
  onDismiss,
  context,
  extraActions,
}: SelectionToolbarProps) {
  const closing = useMotionClosing();
  const { isPluginEnabled } = useBuiltinPlugins();
  const registeredActions = useRegisteredSelectionActions(context, isPluginEnabled);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const caretRef = useRef<HTMLSpanElement>(null);
  const getLiveRectRef = useRef(getLiveRect);
  getLiveRectRef.current = getLiveRect;

  useOutsideDismiss({
    open: isEditingExisting && !closing && Boolean(onDismiss),
    onDismiss: () => onDismiss?.(),
    isInside: (target) =>
      Boolean(
        toolbarRef.current?.contains(target) ||
        (target instanceof Element && target.closest('[data-annotation-id], [data-pdf-anno-id]')),
      ),
    ignoreEscape: () => Boolean(document.querySelector('[data-app-drawer], [data-reader-slide-drawer]')),
  });

  useLayoutEffect(() => {
    if (closing) return;
    let rafId: number | null = null;
    let cachedWidth = 0;
    let cachedHeight = 0;
    let cachedCaretWidth = 12;

    const readDimensions = (el: HTMLDivElement) => {
      cachedWidth = el.offsetWidth;
      cachedHeight = el.offsetHeight;
      cachedCaretWidth = caretRef.current?.offsetWidth || 12;
    };

    const applyLivePosition = () => {
      rafId = null;
      const el = toolbarRef.current;
      if (!el) return;

      const liveRect = getLiveRectRef.current?.() ?? rect;
      if (!liveRect || (liveRect.width === 0 && liveRect.height === 0)) {
        el.removeAttribute('data-positioned');
        el.inert = true;
        return;
      }

      if (cachedWidth <= 0 || cachedHeight <= 0) {
        readDimensions(el);
      }
      const caret = caretRef.current;
      const pos = computeToolbarPosition(liveRect, cachedWidth, cachedHeight, cachedCaretWidth);

      if (pos.offscreen) {
        el.removeAttribute('data-positioned');
        el.inert = true;
        return;
      }

      el.style.left = `${pos.clampedLeft}px`;
      el.style.top = `${pos.top}px`;
      el.inert = false;
      el.setAttribute('data-positioned', '');
      el.dataset.placement = pos.placeBelow ? 'below' : 'above';
      if (caret) caret.style.left = `${pos.caretLeft}px`;
    };

    const scheduleSync = () => {
      if (rafId !== null) return;
      rafId = window.requestAnimationFrame(applyLivePosition);
    };

    const readerSurface = toolbarRef.current?.closest('.plip-paper-surface, .plip-reader-screen') ?? null;
    const onScroll = (event: Event) => {
      const target = event.target;
      if (
        target !== window &&
        target !== document &&
        target !== document.documentElement &&
        target !== document.body
      ) {
        if (!(target instanceof Node)) return;
        if (readerSurface && !readerSurface.contains(target) && !target.contains(readerSurface)) {
          return;
        }
      }
      scheduleSync();
    };

    if (toolbarRef.current) readDimensions(toolbarRef.current);
    applyLivePosition();
    const resize = new ResizeObserver((entries) => {
      const el = toolbarRef.current;
      if (!el) return;
      const entry = entries[entries.length - 1];
      const box = entry?.borderBoxSize?.[0];
      if (box && box.inlineSize > 0 && box.blockSize > 0) {
        cachedWidth = Math.round(box.inlineSize);
        cachedHeight = Math.round(box.blockSize);
      } else {
        cachedWidth = el.offsetWidth;
        cachedHeight = el.offsetHeight;
      }
      cachedCaretWidth = caretRef.current?.offsetWidth || 12;
      scheduleSync();
    });
    if (toolbarRef.current) resize.observe(toolbarRef.current);
    window.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('resize', scheduleSync, { passive: true });
    document.addEventListener('selectionchange', scheduleSync);

    return () => {
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      resize.disconnect();
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', scheduleSync);
      document.removeEventListener('selectionchange', scheduleSync);
    };
  }, [closing, rect]);

  const actions = resolveSelectionActions<SelectionActionIcon>([
    {
      id: 'core.copy',
      label: translate('复制'),
      icon: Copy,
      order: 10,
      group: 'core',
      onSelect: onCopy,
    },
    onWriteThought
      ? {
          id: 'notes.thought',
          label: translate('写想法'),
          icon: MessageSquarePlus,
          order: 20,
          group: 'notes',
          onSelect: onWriteThought,
        }
      : null,
    {
      id: 'core.lookup',
      label: translate('查词'),
      icon: BookOpen,
      order: 30,
      group: 'core',
      onSelect: onLookupWord,
    },
    onAskAi
      ? {
          id: 'ai.ask',
          label: translate('AI 问书'),
          icon: Bot,
          order: 40,
          group: 'ai',
          onSelect: onAskAi,
        }
      : null,
    onSpeakHere
      ? {
          id: 'core.speak',
          label: translate('听此段'),
          title: translate('从此处开始朗读'),
          icon: Volume2,
          order: 50,
          group: 'core',
          onSelect: onSpeakHere,
        }
      : null,
    ...registeredActions,
    ...(extraActions ?? []),
  ], context);

  const actionCount = actions.length;
  const gridColsClass =
    actionCount >= 5
      ? 'grid-cols-5'
      : actionCount === 4
        ? 'grid-cols-4'
        : actionCount === 3
          ? 'grid-cols-3'
          : 'grid-cols-2';

  return (
    <div
      ref={toolbarRef}
      data-selection-toolbar="true"
      data-motion-state={closing ? 'closing' : 'open'}
      inert={closing}
      aria-hidden={closing || undefined}
      onMouseDown={(e) => e.preventDefault()}
      onTouchStart={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
      className="plip-motion-popover plip-selection-toolbar fixed z-[var(--plip-z-popover)] rounded-2xl bg-[var(--plip-popover-bg)] px-2 py-2 text-[var(--plip-popover-text)] shadow-[var(--plip-popover-shadow)]"
    >
      {/* Pointer caret toward selected text */}
      <span
        ref={caretRef}
        className="plip-selection-caret pointer-events-none absolute rotate-45 bg-[var(--plip-popover-bg)]"
      />

      {/* Row 1: Core & Plugin Selection Actions (via reader.selection.action registry) */}
      <div className={`plip-selection-actions grid ${gridColsClass} gap-0.5 text-[10.5px] sm:text-[11px] font-medium whitespace-nowrap`}>
        {actions.map((action) => {
          const Icon = action.icon;
          return (
            <button
              key={action.id}
              type="button"
              onClick={() => {
                triggerHaptic('selection');
                action.onSelect();
              }}
              title={action.title}
              className="flex flex-col items-center gap-1 rounded-[10px] py-1.5 text-[var(--plip-popover-text)] opacity-90 transition hover:bg-current/12 hover:opacity-100 active:bg-current/18 cursor-pointer"
            >
              <Icon className="size-4" />
              <span>{action.label}</span>
            </button>
          );
        })}
      </div>

      {/* Row 2: Unified Highlight Styles + Snap-to-Sentence + Colors + Delete */}
      {onApplyMark && context?.notesEnabled !== false && (() => {
        const activeColorHex = HIGHLIGHT_COLORS.find((c) => c.id === activeColor)?.hex ?? 'var(--plip-accent)';
        return (
      <div className="plip-selection-format mt-1.5 flex flex-nowrap items-center justify-between gap-2.5 pt-1.5 px-1">
        <div className="plip-selection-styles flex shrink-0 items-center gap-1.5">
          {HIGHLIGHT_STYLES.map((st) => {
            const active = activeStyle === st.id;
            return (
              <button
                key={st.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  triggerHaptic('selection');
                  onApplyMark(st.id, activeColor);
                }}
                className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-[7px] px-1.5 py-1 pointer-fine:py-0.5 text-[10.5px] text-[var(--plip-popover-text)] transition cursor-pointer ${
                  active
                    ? 'bg-current/18 font-semibold opacity-100'
                    : 'font-normal opacity-60 hover:bg-current/12 hover:opacity-90'
                }`}
              >
                {st.id === 'wavy' ? (
                  <span
                    aria-hidden="true"
                    style={active ? { textDecorationColor: activeColorHex } : undefined}
                    className={`plip-selection-style-symbol text-[11px] leading-none underline decoration-wavy underline-offset-2 text-current ${
                      active ? 'font-semibold' : 'font-normal decoration-current/50'
                    }`}
                  >
                    A
                  </span>
                ) : st.id === 'underline' ? (
                  <span
                    aria-hidden="true"
                    style={active ? { textDecorationColor: activeColorHex } : undefined}
                    className={`plip-selection-style-symbol text-[11px] leading-none underline underline-offset-2 text-current ${
                      active ? 'font-semibold' : 'font-normal decoration-current/50'
                    }`}
                  >
                    A
                  </span>
                ) : (
                  <span
                    aria-hidden="true"
                    style={active ? { backgroundColor: `color-mix(in srgb, ${activeColorHex} 45%, transparent)` } : undefined}
                    className={`plip-selection-style-symbol rounded-[4px] px-1 py-px text-[10px] leading-none text-current ${
                      active
                        ? 'font-semibold'
                        : 'bg-current/15 font-normal'
                    }`}
                  >
                    A
                  </span>
                )}
                <span>{localizeLabel(st.label)}</span>
              </button>
            );
          })}
        </div>

        <div className="plip-selection-colors flex shrink-0 items-center gap-1">
          {canSnapSentence && onSnapToSentence && !isEditingExisting && (
            <button
              type="button"
              onClick={() => {
                triggerHaptic('selection');
                onSnapToSentence();
              }}
              title={translate("自动选中完整句子")}
              className="plip-selection-snap mr-0.5 inline-flex shrink-0 items-center gap-0.5 whitespace-nowrap rounded-[7px] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--plip-popover-text)] opacity-75 transition hover:bg-current/12 hover:opacity-100 active:bg-current/18 cursor-pointer"
            >
              <Maximize2 className="size-3 shrink-0" />
              <span>{translate("整句")}</span>
            </button>
          )}

          {HIGHLIGHT_COLORS.map((c) => {
            const selected = activeColor === c.id;
            return (
              <button
                key={c.id}
                type="button"
                title={localizeLabel(c.label)}
                aria-label={localizeLabel(c.label)}
                aria-pressed={selected}
                onClick={() => {
                  triggerHaptic('selection');
                  onApplyMark(activeStyle, c.id);
                }}
                className="plip-selection-color grid size-6 pointer-fine:size-4.5 cursor-pointer place-items-center rounded-full transition-transform hover:scale-115"
              >
                <span
                  aria-hidden="true"
                  className="plip-selection-color-dot grid size-4 place-items-center rounded-full"
                  style={{ backgroundColor: c.hex }}
                >
                  {selected && (
                    <Check
                      className={`size-3 ${c.id === 'amber' || c.id === 'green' ? 'text-black/85' : 'text-white'} drop-shadow-xs`}
                    />
                  )}
                </span>
              </button>
            );
          })}

          {isEditingExisting && onDelete && (
            <button
              type="button"
              onClick={() => {
                triggerHaptic('light');
                onDelete();
              }}
              title={translate("删除划线")}
              aria-label={translate("删除划线")}
              className="relative plip-nav-hit ml-0.5 rounded-full p-1 text-[color-mix(in_srgb,var(--plip-danger)_55%,var(--plip-popover-text))] transition hover:bg-[color-mix(in_srgb,var(--plip-danger)_24%,transparent)] hover:opacity-100 [[data-eink=on]_&]:text-[var(--plip-popover-text)] [[data-eink=on]_&]:hover:bg-current/15 cursor-pointer"
            >
              <Trash2 className="size-3.5" />
            </button>
          )}
        </div>
      </div>
        );
      })()}
    </div>
  );
});
