import { Component, Suspense, useEffect, useState, type ReactNode } from 'react';
import { translate } from '../../lib/i18n';

interface DeferredViewProps {
  children: ReactNode;
  fallback: (failed: boolean) => ReactNode;
}

export class DeferredView extends Component<DeferredViewProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    const { fallback, children } = this.props;
    if (this.state.failed) return fallback(true);
    return <Suspense fallback={fallback(false)}>{children}</Suspense>;
  }
}

export function DeferredViewStatus({ failed, onBack, delayMs = 0, isPending }: {
  failed: boolean;
  onBack?: () => void;
  delayMs?: number;
  isPending?: () => boolean;
}) {
  const [elapsed, setElapsed] = useState(false);
  useEffect(() => {
    if (failed || delayMs <= 0) return;
    const timer = window.setTimeout(() => {
      if (isPending?.() !== false) setElapsed(true);
    }, delayMs);
    return () => window.clearTimeout(timer);
  }, [failed, delayMs, isPending]);

  if (!failed && delayMs > 0 && !elapsed) return null;

  return (
    <div className="grid h-full min-h-24 place-content-center gap-3 px-6 py-5 text-center text-sm">
      <p role={failed ? 'alert' : 'status'} className="text-[var(--plip-ink-soft)]">
        {failed ? translate("操作失败，请稍后重试。") : translate("读取中…")}
      </p>
      {(failed || onBack) && (
        <div className="flex justify-center gap-2">
          {onBack && (
            <button type="button" onClick={onBack} className="cursor-pointer rounded-lg px-3 py-2 text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)]">
              {translate("返回书架")}
            </button>
          )}
          {failed && (
            <button type="button" onClick={() => window.location.reload()} className="cursor-pointer rounded-lg bg-[var(--plip-accent-soft)] px-3 py-2 text-[var(--plip-accent)]">
              {translate("刷新")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
