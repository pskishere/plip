import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronRight, ChevronUpDown } from '../icons/IconfontIcons';
import { readSafeAreaInsets } from '../../lib/foldable';
import { triggerHaptic } from '../../lib/native/haptics';
import { isCoarsePointerMobile } from '../../lib/native/mobileNative';
import { PopoverPresence } from './MotionPresence';

export interface SelectMenuOption<Value extends string> {
  value: Value;
  label: string;
  lang?: string;
  icon?: ReactNode;
  className?: string;
}

interface SelectMenuProps<Value extends string> {
  id?: string;
  label: string;
  prefix?: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  comfortable?: boolean;
  pill?: boolean;
  plain?: boolean;
  iconOnly?: boolean;
  chevronDirection?: 'down' | 'right';
  anchorRef?: RefObject<HTMLElement | null>;
  value: Value;
  options: readonly SelectMenuOption<Value>[];
  onChange: (value: Value) => void;
  disabled?: boolean;
  className?: string;
}

type PopoverPosition = CSSProperties & { '--plip-popover-offset': string };

const ZERO_INSETS = { top: 0, right: 0, bottom: 0, left: 0 };

function measureMenuPosition(
  trigger: HTMLElement,
  anchorEl: HTMLElement | null | undefined,
  optionCount: number,
  comfortable: boolean,
): PopoverPosition {
  const rect = (anchorEl ?? trigger).getBoundingClientRect();
  const coarse = isCoarsePointerMobile();
  const safe = coarse ? readSafeAreaInsets() : ZERO_INSETS;
  const margin = 8;
  const gap = 5;
  const minLeft = safe.left + margin;
  const maxRight = window.innerWidth - safe.right - margin;
  const availableWidth = Math.max(120, maxRight - minLeft);
  const minWidth = Math.min(Math.max(rect.width, comfortable ? 152 : 140), availableWidth);
  const maxHeightCap = coarse ? 264 : 304;
  const below = window.innerHeight - safe.bottom - rect.bottom - gap - margin;
  const above = rect.top - safe.top - gap - margin;
  const rowHeight = coarse ? 34 : (comfortable ? 32 : 28);
  const listHeight = optionCount * rowHeight + 10;
  const showAbove = below < Math.min(maxHeightCap, listHeight) && above > below;
  const preferredMaxWidth = Math.min(availableWidth, Math.max(minWidth, 320));
  const preferRightAlign =
    rect.left + rect.width / 2 > (minLeft + maxRight) / 2 && rect.right - minLeft >= minWidth;
  let horizontalPos: Pick<CSSProperties, 'left' | 'right' | 'maxWidth'>;
  let originX: string;
  if (preferRightAlign) {
    const clampedRight = Math.min(maxRight, Math.max(rect.right, minLeft + minWidth));
    const rightSpace = Math.max(minWidth, clampedRight - minLeft);
    horizontalPos = {
      right: Math.max(safe.right + margin, window.innerWidth - clampedRight),
      maxWidth: Math.min(preferredMaxWidth, rightSpace),
    };
    originX = 'right';
  } else {
    const left = Math.max(minLeft, Math.min(rect.left, maxRight - minWidth));
    const leftSpace = Math.max(minWidth, maxRight - left);
    horizontalPos = {
      left,
      maxWidth: Math.min(preferredMaxWidth, leftSpace),
    };
    originX = `${Math.min(minWidth, Math.max(0, rect.left + rect.width / 2 - left))}px`;
  }
  return {
    ...horizontalPos,
    minWidth,
    width: 'max-content',
    transformOrigin: `${originX} ${showAbove ? 'bottom' : 'top'}`,
    '--plip-popover-offset': showAbove ? '4px' : '-4px',
    maxHeight: Math.max(0, Math.min(maxHeightCap, showAbove ? above : below)),
    ...(showAbove ? { bottom: window.innerHeight - rect.top + gap } : { top: rect.bottom + gap }),
  };
}

export function SelectMenu<Value extends string>({
  id, label, prefix, size = 'sm', comfortable = false, pill = false, plain = false, iconOnly = false, chevronDirection = 'down', anchorRef, value, options, onChange, disabled = false, className = '',
}: SelectMenuProps<Value>) {
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const search = useRef({ text: '', timestamp: 0 });
  const needsScrollSyncRef = useRef(false);
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [position, setPosition] = useState<PopoverPosition>();
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value));
  const selected = options[selectedIndex];
  const isDisabled = disabled || !selected;
  const expanded = open && !isDisabled;

  useEffect(() => {
    if (!expanded || !triggerRef.current) return;
    const trigger = triggerRef.current;
    const placeList = () => {
      setPosition(measureMenuPosition(trigger, anchorRef?.current, options.length, comfortable));
    };
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !trigger.contains(event.target) && !listRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const dismissOnScroll = (event: Event) => {
      if (event.target !== listRef.current) setOpen(false);
    };
    document.addEventListener('pointerdown', dismissOutside, true);
    window.addEventListener('scroll', dismissOnScroll, { capture: true, passive: true });
    window.addEventListener('resize', placeList, { passive: true });
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      window.removeEventListener('scroll', dismissOnScroll, { capture: true });
      window.removeEventListener('resize', placeList);
    };
  }, [anchorRef, expanded, options.length, comfortable]);

  useLayoutEffect(() => {
    if (!expanded || !needsScrollSyncRef.current) return;
    needsScrollSyncRef.current = false;
    // Short menus never overflow their max-height cap, so skip forced layout reads.
    if (options.length <= 6) return;
    const list = listRef.current;
    const option = list?.children[activeIndex];
    if (!list || !(option instanceof HTMLElement)) return;
    if (list.scrollHeight <= list.clientHeight) return;
    const pad = 4;
    if (option.offsetTop - pad < list.scrollTop) {
      list.scrollTop = Math.max(0, option.offsetTop - pad);
    }
    const bottom = option.offsetTop + option.offsetHeight + pad;
    if (bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = bottom - list.clientHeight;
    }
  }, [expanded, activeIndex, options.length]);

  function openList(index = selectedIndex) {
    search.current.text = '';
    needsScrollSyncRef.current = options.length > 6;
    if (triggerRef.current) {
      setPosition(measureMenuPosition(triggerRef.current, anchorRef?.current, options.length, comfortable));
    }
    setActiveIndex(index);
    setOpen(true);
    if (!isCoarsePointerMobile()) triggerRef.current?.focus({ preventScroll: true });
  }

  function choose(index: number) {
    const option = options[index];
    setOpen(false);
    if (option && option.value !== value) {
      triggerHaptic('selection');
      onChange(option.value);
    }
  }

  function handleKey(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.nativeEvent.isComposing) return;

    switch (event.key) {
      case 'Tab':
        setOpen(false);
        return;
      case 'Escape':
        if (!expanded) return;
        setOpen(false);
        break;
      case 'Enter':
      case ' ':
        if (!expanded) return;
        choose(activeIndex);
        break;
      case 'ArrowDown':
      case 'ArrowUp': {
        const step = event.key === 'ArrowDown' ? 1 : -1;
        if (expanded) {
          needsScrollSyncRef.current = true;
          setActiveIndex(Math.min(options.length - 1, Math.max(0, activeIndex + step)));
        } else {
          openList();
        }
        break;
      }
      case 'Home':
      case 'End': {
        const index = event.key === 'Home' ? 0 : options.length - 1;
        if (expanded) {
          needsScrollSyncRef.current = true;
          setActiveIndex(index);
        } else {
          openList(index);
        }
        break;
      }
      default: {
        if (event.key.length !== 1) return;
        const now = Date.now();
        const text = (now - search.current.timestamp < 600 ? search.current.text : '') + event.key.toLocaleLowerCase();
        search.current = { text, timestamp: now };
        const index = options.findIndex((option) => option.label.toLocaleLowerCase().startsWith(text));
        if (index >= 0) {
          if (expanded) {
            needsScrollSyncRef.current = true;
            setActiveIndex(index);
          } else {
            openList(index);
            search.current = { text, timestamp: now };
          }
        }
      }
    }
    event.preventDefault();
    event.stopPropagation();
  }

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-label={label}
        aria-expanded={expanded}
        aria-controls={expanded ? listId : undefined}
        aria-activedescendant={expanded ? `${listId}-${activeIndex}` : undefined}
        disabled={isDisabled}
        onClick={() => { if (expanded) setOpen(false); else openList(); }}
        onBlur={(event) => {
          if (isCoarsePointerMobile()) return;
          if (listRef.current?.contains(event.relatedTarget as Node | null)) return;
          setOpen(false);
        }}
        onKeyDown={handleKey}
        data-size={size}
        data-pill={pill ? 'true' : undefined}
        data-plain={plain ? 'true' : undefined}
        data-icon-only={iconOnly ? 'true' : undefined}
        className={`plip-select-trigger plip-press-control plip-nav-hit ${/\b(?:absolute|fixed|sticky)\b/.test(className) ? '' : 'relative'} inline-flex min-w-0 max-w-full items-center gap-1.5 text-left font-medium text-[var(--plip-ink-soft)] transition-colors enabled:cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)] disabled:opacity-50 ${
          iconOnly
            ? 'justify-center bg-transparent enabled:hover:text-[var(--plip-ink)]'
            : plain
              ? 'bg-transparent shadow-none enabled:hover:bg-[var(--plip-surface-hover)] enabled:hover:text-[var(--plip-ink)] aria-expanded:bg-[var(--plip-surface-hover)] aria-expanded:text-[var(--plip-ink)]'
              : 'bg-[var(--plip-btn-secondary-bg)] shadow-[var(--plip-btn-secondary-shadow)] enabled:hover:bg-[var(--plip-btn-secondary-hover-bg)] enabled:hover:text-[var(--plip-ink)] enabled:hover:shadow-[var(--plip-btn-secondary-hover-shadow)] aria-expanded:bg-[var(--plip-btn-secondary-hover-bg)] aria-expanded:text-[var(--plip-ink)] aria-expanded:shadow-[var(--plip-btn-secondary-hover-shadow)]'
        } ${className}`}
      >
        {!iconOnly && prefix && <span className="shrink-0 text-[var(--plip-ink-muted)]">{prefix}</span>}
        {!iconOnly && selected?.icon}
        {!iconOnly && <span lang={selected?.lang} className="min-w-0 flex-1 truncate">{selected?.label}</span>}
        {chevronDirection === 'right'
          ? <ChevronRight className="size-3 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />
          : <ChevronUpDown className="size-3 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />}
      </button>
      {createPortal(
        <PopoverPresence>{expanded && position && (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={label}
          style={position}
          className="plip-menu fixed z-[var(--plip-z-select,75)] overflow-y-auto overscroll-contain"
        >
          {(() => {
            const hasAnyIcon = options.some((opt) => Boolean(opt.icon));
            return options.map((option, index) => {
              const isSelected = index === selectedIndex;
              return (
                <li
                  key={option.value}
                  id={`${listId}-${index}`}
                  role="option"
                  lang={option.lang}
                  aria-selected={isSelected}
                  data-active={index === activeIndex ? 'true' : undefined}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseEnter={() => {
                    if (activeIndex !== index) setActiveIndex(index);
                  }}
                  onClick={() => choose(index)}
                  className={`plip-menu-item ${option.className ?? ''}`}
                >
                  {hasAnyIcon && (
                    <span className="plip-menu-slot" aria-hidden="true">
                      {option.icon ?? null}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 break-words">{option.label}</span>
                  <span className="plip-menu-slot" aria-hidden="true">
                    {isSelected ? <Check className="size-3.5" aria-hidden="true" /> : null}
                  </span>
                </li>
              );
            });
          })()}
        </ul>
        )}</PopoverPresence>,
        triggerRef.current?.closest('.plip-app-drawer')?.parentElement ?? document.body
      )}
    </>
  );
}
