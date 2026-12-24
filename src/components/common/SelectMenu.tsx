import { useId, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronRight } from '../icons/IconfontIcons';
import { readSafeAreaInsets } from '../../lib/foldable';
import { triggerHaptic } from '../../lib/native/haptics';
import { isCoarsePointerMobile } from '../../lib/native/mobileNative';
import { Drawer, DrawerHeader } from './Drawer';
import { MotionPresence, PopoverPresence } from './MotionPresence';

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
  comfortable?: boolean;
  iconOnly?: boolean;
  chevronDirection?: 'down' | 'right';
  anchorRef?: RefObject<HTMLElement | null>;
  value: Value;
  options: readonly SelectMenuOption<Value>[];
  onChange: (value: Value) => void;
  disabled?: boolean;
  className?: string;
}

export function SelectMenu<Value extends string>({
  id, label, prefix, comfortable = false, iconOnly = false, chevronDirection = 'down', anchorRef, value, options, onChange, disabled = false, className = '',
}: SelectMenuProps<Value>) {
  const listId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const search = useRef({ text: '', timestamp: 0 });
  const [open, setOpen] = useState(false);
  const [mobileSheet, setMobileSheet] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const [position, setPosition] = useState<CSSProperties & { '--plip-popover-offset': string }>();
  const selectedIndex = Math.max(0, options.findIndex((option) => option.value === value));
  const selected = options[selectedIndex];
  const isDisabled = disabled || !selected;
  const expanded = open && !isDisabled;

  useLayoutEffect(() => {
    if (!expanded || mobileSheet || !triggerRef.current) return;
    const trigger = triggerRef.current;
    const placeList = () => {
      const rect = (anchorRef?.current ?? trigger).getBoundingClientRect();
      const safe = readSafeAreaInsets();
      const margin = 8;
      const gap = 5;
      const minLeft = safe.left + margin;
      const maxRight = window.innerWidth - safe.right - margin;
      const availableWidth = Math.max(120, maxRight - minLeft);
      const width = Math.min(Math.max(rect.width, comfortable ? 160 : 148), availableWidth);
      const below = window.innerHeight - safe.bottom - rect.bottom - gap - margin;
      const above = rect.top - safe.top - gap - margin;
      const listHeight = comfortable ? options.length * 38 + 10 : options.length * 32 + 8;
      const showAbove = below < Math.min(248, listHeight) && above > below;
      const left = Math.max(minLeft, Math.min(rect.left, maxRight - width));
      const originX = Math.min(width, Math.max(0, rect.left + rect.width / 2 - left));
      setPosition({
        left,
        width,
        transformOrigin: `${originX}px ${showAbove ? 'bottom' : 'top'}`,
        '--plip-popover-offset': showAbove ? '4px' : '-4px',
        maxHeight: Math.max(0, Math.min(248, showAbove ? above : below)),
        ...(showAbove ? { bottom: window.innerHeight - rect.top + gap } : { top: rect.bottom + gap }),
      });
    };
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !trigger.contains(event.target) && !listRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    const dismissOnScroll = (event: Event) => {
      if (event.target !== listRef.current) setOpen(false);
    };
    placeList();
    document.addEventListener('pointerdown', dismissOutside, true);
    window.addEventListener('scroll', dismissOnScroll, { capture: true, passive: true });
    window.addEventListener('resize', placeList, { passive: true });
    return () => {
      document.removeEventListener('pointerdown', dismissOutside, true);
      window.removeEventListener('scroll', dismissOnScroll, { capture: true });
      window.removeEventListener('resize', placeList);
    };
  }, [anchorRef, expanded, mobileSheet, options.length, comfortable]);

  useLayoutEffect(() => {
    const list = listRef.current;
    const option = list?.children[activeIndex];
    if (!list || !(option instanceof HTMLElement)) return;
    if (option.offsetTop < list.scrollTop) list.scrollTop = option.offsetTop;
    const bottom = option.offsetTop + option.offsetHeight;
    if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
  }, [activeIndex, position]);

  function openList(index = selectedIndex) {
    search.current.text = '';
    setActiveIndex(index);
    const useSheet = isCoarsePointerMobile() && window.innerWidth < 640;
    setMobileSheet(useSheet);
    setOpen(true);
    if (!useSheet) triggerRef.current?.focus({ preventScroll: true });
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
        if (expanded) setActiveIndex(Math.min(options.length - 1, Math.max(0, activeIndex + step)));
        else openList();
        break;
      }
      case 'Home':
      case 'End': {
        const index = event.key === 'Home' ? 0 : options.length - 1;
        if (expanded) setActiveIndex(index);
        else openList(index);
        break;
      }
      default: {
        if (event.key.length !== 1) return;
        const now = Date.now();
        const text = (now - search.current.timestamp < 600 ? search.current.text : '') + event.key.toLocaleLowerCase();
        search.current = { text, timestamp: now };
        const index = options.findIndex((option) => option.label.toLocaleLowerCase().startsWith(text));
        if (index >= 0) {
          if (expanded) setActiveIndex(index);
          else {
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
        onBlur={() => { if (!mobileSheet) setOpen(false); }}
        onKeyDown={handleKey}
        className={`plip-press-control inline-flex min-w-0 max-w-full items-center gap-2 rounded-lg px-2.5 text-left text-xs font-medium text-[var(--plip-ink-soft)] transition-colors enabled:cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)] disabled:opacity-50 ${iconOnly ? 'justify-center' : 'bg-[var(--plip-surface-muted)]'} enabled:hover:bg-[var(--plip-surface-hover)] aria-expanded:bg-[var(--plip-surface-hover)] ${className}`}
      >
        {!iconOnly && prefix && <span className="shrink-0 text-[var(--plip-ink-muted)]">{prefix}</span>}
        {!iconOnly && selected?.icon}
        {!iconOnly && <span lang={selected?.lang} className="min-w-0 flex-1 truncate">{selected?.label}</span>}
        {chevronDirection === 'right'
          ? <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
          : <ChevronDown className="size-3.5 shrink-0 motion-safe:transition-transform [[aria-expanded=true]>&]:rotate-180" aria-hidden="true" />}
      </button>
      {mobileSheet ? (
        <MotionPresence>
          {expanded && (
            <Drawer label={label} onClose={() => setOpen(false)} compact>
              <DrawerHeader title={label} onClose={() => setOpen(false)} />
              <ul
                id={listId}
                role="listbox"
                aria-label={label}
                className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-2"
              >
                {options.map((option, index) => {
                  const isSelected = index === selectedIndex;
                  return (
                    <li key={option.value} id={`${listId}-${index}`} role="option" lang={option.lang} aria-selected={isSelected}>
                      <button
                        type="button"
                        onClick={() => choose(index)}
                        className={`plip-action-sheet-item ${isSelected ? 'font-semibold text-[var(--plip-accent)]' : ''} ${option.className ?? ''}`}
                      >
                        {option.icon}
                        <span className="min-w-0 flex-1 break-words">{option.label}</span>
                        {isSelected && <Check className="size-4 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </Drawer>
          )}
        </MotionPresence>
      ) : createPortal(
        <PopoverPresence>{expanded && position && (
        <ul
          ref={listRef}
          id={listId}
          role="listbox"
          aria-label={label}
          style={position}
          className={`fixed z-[75] overflow-y-auto overscroll-contain rounded-xl bg-[var(--plip-surface)] text-xs text-[var(--plip-ink)] shadow-[var(--plip-shadow-lg)] ${comfortable ? 'grid gap-1 p-1.5' : 'p-1'}`}
        >
          {options.map((option, index) => (
            <li
              key={option.value}
              id={`${listId}-${index}`}
              role="option"
              lang={option.lang}
              aria-selected={index === selectedIndex}
              data-active={index === activeIndex || undefined}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => choose(index)}
              className={`flex ${comfortable ? 'min-h-[34px]' : 'min-h-8'} cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 hover:bg-[var(--plip-surface-hover)] ${index === selectedIndex ? 'font-semibold text-[var(--plip-accent)]' : ''} ${index === activeIndex ? 'bg-[var(--plip-accent-soft)]' : ''} ${option.className ?? ''}`}
            >
              {option.icon}
              <span className="min-w-0 flex-1 break-words">{option.label}</span>
              {index === selectedIndex && <Check className="size-3 shrink-0" aria-hidden="true" />}
            </li>
          ))}
        </ul>
        )}</PopoverPresence>,
        triggerRef.current?.closest('.plip-app-drawer')?.parentElement ?? document.body
      )}
    </>
  );
}
