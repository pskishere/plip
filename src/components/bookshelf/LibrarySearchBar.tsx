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
}

export function LibrarySearchBar({ inputProps, inputRef, clearLabel, onClear, actions, wide = false, fluid = false, compact = false }: LibrarySearchBarProps) {
  const localRef = useRef<HTMLInputElement>(null);
  const ref = inputRef ?? localRef;
  return (
    <div className={`flex min-w-0 flex-1 items-center rounded-full border border-transparent bg-[var(--plip-surface-muted)]/90 px-1 py-0.5 transition focus-within:bg-[var(--plip-surface-hover)] page-desktop:rounded-lg page-desktop:p-0.5 ${fluid ? "" : "page-desktop:flex-none"}`}>
      <div className={`relative flex min-w-0 flex-1 items-center ${
        fluid ? '' : wide ? 'page-desktop:w-72 @[920px]/page:pointer-fine:w-80' : 'page-desktop:w-44 @[920px]/page:pointer-fine:w-52'
      }`}>
        <Search
          className={`pointer-events-none absolute left-2.5 text-[var(--plip-ink-muted)] ${compact ? 'size-3.5' : 'size-4'}`}
          aria-hidden="true"
        />
        <input
          {...inputProps}
          ref={ref}
          className={`${compact ? 'h-7 pl-8 pr-6 text-xs' : 'h-9.5 page-desktop:h-7 pl-9 pr-7 text-[15px] page-desktop:text-xs'} w-full min-w-0 appearance-none bg-transparent outline-none placeholder:text-[var(--plip-ink-muted)] [&::-webkit-search-cancel-button]:appearance-none`}
        />
        {inputProps.value && (
          <button
            type="button"
            onClick={() => {
              onClear();
              ref.current?.focus();
            }}
            aria-label={clearLabel}
            className="absolute right-0.5 grid size-6 cursor-pointer place-items-center rounded-md text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] plip-close-button"
          >
            <X className="size-3.5" aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-0.5 pr-0.5 text-[10.5px]">
        {actions}
      </div>
    </div>
  );
}
