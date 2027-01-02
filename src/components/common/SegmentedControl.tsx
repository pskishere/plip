import type { ReactNode } from 'react';
import { triggerHaptic } from '../../lib/native/haptics';

export type SegmentedControlSize = 'sm' | 'md' | 'lg';

export interface SegmentedControlOption<Value extends string> {
  value: Value;
  label: ReactNode;
  ariaLabel?: string;
  disabled?: boolean;
  title?: string;
}

export interface SegmentedControlProps<Value extends string> {
  options: ReadonlyArray<SegmentedControlOption<Value>>;
  value: Value;
  onChange: (value: Value) => void;
  ariaLabel?: string;
  size?: SegmentedControlSize;
  fullWidth?: boolean;
  className?: string;
  itemClassName?: string;
}

export function SegmentedControl<Value extends string>({
  options,
  value,
  onChange,
  ariaLabel,
  size = 'sm',
  fullWidth = false,
  className = '',
  itemClassName = '',
}: SegmentedControlProps<Value>) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      data-size={size}
      className={`plip-segmented ${fullWidth ? 'flex w-full' : 'inline-flex'} items-center ${className}`}
    >
      {options.map((option) => {
        const active = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={active}
            aria-label={option.ariaLabel}
            title={option.title}
            disabled={option.disabled}
            onClick={() => {
              if (active || option.disabled) return;
              triggerHaptic('selection');
              onChange(option.value);
            }}
            className={`plip-segmented-item plip-press-control plip-nav-hit relative inline-flex items-center justify-center font-medium whitespace-nowrap transition-[color,background-color,opacity,transform] select-none enabled:cursor-pointer disabled:cursor-not-allowed disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[var(--plip-accent)] ${
              fullWidth ? 'min-w-0 flex-1' : ''
            } ${itemClassName}`}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
