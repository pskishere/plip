import { useId, type ComponentPropsWithoutRef, type ReactNode, type Ref } from 'react';
import { triggerHaptic } from '../../lib/native/haptics';

export interface CheckboxProps
  extends Omit<ComponentPropsWithoutRef<'input'>, 'type' | 'checked' | 'defaultChecked' | 'onChange'> {
  ref?: Ref<HTMLInputElement>;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  label?: ReactNode;
  labelClassName?: string;
  haptic?: boolean;
}

export function Checkbox({
  ref,
  id,
  checked,
  onCheckedChange,
  disabled = false,
  label,
  className = '',
  labelClassName = '',
  haptic = true,
  ...props
}: CheckboxProps) {
  const generatedId = useId();
  const inputId = id ?? (label !== undefined ? generatedId : undefined);

  const input = (
    <input
      ref={ref}
      id={inputId}
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={(event) => {
        if (haptic) triggerHaptic('selection');
        onCheckedChange(event.target.checked);
      }}
      className={`plip-checkbox shrink-0 disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
      {...props}
    />
  );

  if (label === undefined) {
    return input;
  }

  return (
    <label
      htmlFor={inputId}
      className={`inline-flex items-center gap-2 select-none ${
        disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer'
      } ${labelClassName}`}
    >
      {input}
      <span className="min-w-0 text-xs text-[var(--plip-ink)]">{label}</span>
    </label>
  );
}
