import { useRef, type ComponentPropsWithoutRef, type ReactNode, type RefObject } from 'react';
import { Search, X } from '../icons/IconfontIcons';

interface LibrarySearchBarProps {
  inputProps: ComponentPropsWithoutRef<'input'> & { value: string };
  inputRef?: RefObject<HTMLInputElement | null>;
  clearLabel: string;
  onClear: () => void;
  actions: ReactNode;
  wide?: boolean;
  fluid?: boolean;
  compact?: boolean;
  className?: string;
}

export function LibrarySearchBar({ inputProps, inputRef, clearLabel, onClear, actions, wide = false, fluid = false, compact = false, className = '' }: LibrarySearchBarProps) {
  const localRef = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? localRef;
  return (
    <div
      data-tauri-drag-region="false"
      data-compact={compact ? 'true' : undefined}
      className={`plip-search-bar group flex min-w-0 flex-1 items-center pl-1 pr-1 py-0 ${fluid ? "" : "page-desktop:flex-none"} ${className}`}
    >
      <div className={`relative flex h-full min-w-0 flex-1 items-center ${
        fluid ? '' : wide ? 'page-desktop:w-72 @[720px]/page:pointer-fine:w-80 @[920px]/page:pointer-fine:w-96' : 'page-desktop:w-44 @[920px]/page:pointer-fine:w-52'
      }`}>
        <Search
          className="pointer-events-none absolute left-2.5 size-4 text-[var(--plip-ink-muted)] transition-colors group-focus-within:text-[var(--plip-ink-soft)]"
          aria-hidden="true"
        />
        <input
          {...inputProps}
          ref={ref}
          className="h-full w-full min-w-0 appearance-none bg-transparent pl-8.5 pr-7 text-[inherit] text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)] [&::-webkit-search-cancel-button]:appearance-none"
        />
        {inputProps.value && (
          <button
            type="button"
            onClick={() => {
              onClear();
              ref.current?.focus();
            }}
            aria-label={clearLabel}
            className="plip-close-button plip-close-clear absolute right-1 cursor-pointer"
          >
            <X aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 text-[length:var(--plip-control-font-sm)]">
        {actions}
      </div>
    </div>
  );
}
