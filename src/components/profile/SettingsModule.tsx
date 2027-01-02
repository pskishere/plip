import type { ReactNode, Ref } from 'react';
import type { IconComponent } from '../icons/IconfontIcons';

export function SettingsModule({
  icon: Icon,
  label,
  titleId,
  className = '',
  ref,
  action,
  children,
}: {
  icon: IconComponent;
  label: string;
  description?: ReactNode;
  titleId: string;
  className?: string;
  ref?: Ref<HTMLElement>;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section
      aria-labelledby={titleId}
      ref={ref}
      tabIndex={ref ? -1 : undefined}
      className={`plip-settings-card plip-settings-module-card grid grid-cols-1 min-w-0 content-start gap-3.5 ${className}`}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
        <h2
          id={titleId}
          className="plip-settings-module-title plip-settings-row-label min-w-0"
        >
          <Icon className="plip-settings-row-icon" aria-hidden="true" />
          {label}
        </h2>
        {action && (
          <div className="max-w-full shrink-0">
            {action}
          </div>
        )}
      </div>
      {children}
    </section>
  );
}
