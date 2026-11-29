import type { ReactNode } from 'react';
import type { IconComponent } from '../icons/IconfontIcons';

export function SettingsHeading({ id, icon: Icon, children }: {
  id: string;
  icon: IconComponent;
  children: ReactNode;
}) {
  return (
    <h2 id={id} className="flex min-w-0 items-center gap-2 text-sm leading-snug font-bold">
      <Icon aria-hidden="true" className="size-4 shrink-0 text-[var(--plip-accent)]" />
      <span className="min-w-0">{children}</span>
    </h2>
  );
}
