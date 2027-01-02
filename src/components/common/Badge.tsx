import type { ComponentPropsWithoutRef, ReactNode } from 'react';

export type BadgeTone = 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'info';
export type BadgeSize = 'sm' | 'md';
export type BadgeVariant = 'soft' | 'dotted';

export interface BadgeProps extends ComponentPropsWithoutRef<'span'> {
  tone?: BadgeTone;
  size?: BadgeSize;
  variant?: BadgeVariant;
  pill?: boolean;
  children: ReactNode;
}

export function Badge({
  tone = 'neutral',
  size = 'sm',
  variant = 'soft',
  pill = false,
  className = '',
  children,
  ...props
}: BadgeProps) {
  return (
    <span
      data-tone={tone}
      data-size={size}
      data-variant={variant}
      data-pill={pill ? 'true' : undefined}
      className={`plip-badge ${className}`}
      {...props}
    >
      {children}
    </span>
  );
}
