import type { ComponentPropsWithoutRef, Ref } from 'react';

export type ButtonVariant = 'primary' | 'secondary' | 'soft' | 'quiet' | 'ghost' | 'danger';
export type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

export interface ButtonProps extends ComponentPropsWithoutRef<'button'> {
  ref?: Ref<HTMLButtonElement>;
  variant?: ButtonVariant;
  size?: ButtonSize;
  iconOnly?: boolean;
  pill?: boolean;
}

export function Button({
  ref,
  variant = 'secondary',
  size = 'sm',
  iconOnly = false,
  pill = false,
  type = 'button',
  className = '',
  ...props
}: ButtonProps) {
  return (
    <button
      ref={ref}
      type={type}
      data-variant={variant}
      data-size={size}
      data-icon-only={iconOnly ? 'true' : undefined}
      data-pill={pill ? 'true' : undefined}
      className={`plip-btn plip-press-control plip-nav-hit relative ${className}`}
      {...props}
    />
  );
}
