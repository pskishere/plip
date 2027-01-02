import { Component, Suspense, useEffect, useState, type ErrorInfo, type ReactNode } from 'react';
import { translate } from '../../lib/i18n';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { checkForPwaUpdate, isDynamicImportError, reloadToLatestApp } from '../../lib/pwa';

interface DeferredViewProps {
  children: ReactNode;
  fallback: (failed: boolean) => ReactNode;
  resetKey?: string | number | boolean;
}

export class DeferredView extends Component<DeferredViewProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[DeferredView] render or load error:', error, info.componentStack);
    if (isDynamicImportError(error) && !isTauriApp() && (typeof navigator === 'undefined' || navigator.onLine !== false)) {
      void checkForPwaUpdate();
    }
  }

  componentDidUpdate(prevProps: DeferredViewProps) {
    if (this.state.failed && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ failed: false });
    }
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
            <button type="button" onClick={onBack} className="cursor-pointer rounded-[var(--plip-control-radius-md)] bg-[var(--plip-btn-secondary-bg)] px-4 py-1.5 text-xs font-medium text-[var(--plip-ink-soft)] shadow-[var(--plip-btn-secondary-shadow)] transition hover:bg-[var(--plip-btn-secondary-hover-bg)] hover:text-[var(--plip-ink)] hover:shadow-[var(--plip-btn-secondary-hover-shadow)]">
              {translate("返回书架")}
            </button>
          )}
          {failed && (
            <button type="button" onClick={() => void reloadToLatestApp()} className="cursor-pointer rounded-[var(--plip-control-radius-md)] bg-[var(--plip-accent-soft-solid)] px-4 py-1.5 text-xs font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent-soft-solid-hover)]">
              {translate("刷新")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
