import type { ComponentPropsWithoutRef, Ref } from 'react';
import { triggerHaptic } from '../../lib/native/haptics';

export interface SwitchProps
  extends Omit<ComponentPropsWithoutRef<'input'>, 'type' | 'role' | 'checked' | 'defaultChecked' | 'onChange'> {
  ref?: Ref<HTMLInputElement>;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  haptic?: boolean;
}

export function Switch({
  ref,
  checked,
  onCheckedChange,
  disabled = false,
  haptic = true,
  className = '',
  ...props
}: SwitchProps) {
  return (
    <input
      ref={ref}
      type="checkbox"
      role="switch"
      checked={checked}
      disabled={disabled}
      onChange={(event) => {
        if (haptic) triggerHaptic('selection');
        onCheckedChange(event.target.checked);
      }}
      className={`plip-setting-switch shrink-0 disabled:cursor-not-allowed disabled:opacity-50 ${className}`}
      {...props}
    />
  );
}
