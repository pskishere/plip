import { Component, type ErrorInfo, type ReactNode } from 'react';
import { translate } from '../../lib/i18n';
import { isTauriApp } from '../../lib/native/tauriBridge';
import { RotateCcw, X } from '../icons/IconfontIcons';

export interface PluginErrorBoundaryProps {
  pluginId: string;
  pluginName?: string;
  variant?: 'page' | 'drawer' | 'section';
  resetKey?: string | number | boolean;
  onClose?: () => void;
  children: ReactNode;
}

interface PluginErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
  busyAction: 'disable' | 'rollback' | null;
  canDisable: boolean;
  canRollback: boolean;
  actionError: string;
}

/**
 * Isolates rendering failures thrown by external or feature plugin UI so a broken
 * plugin degrades locally instead of crashing the reader or workspace shell.
 */
export class PluginErrorBoundary extends Component<
  PluginErrorBoundaryProps,
  PluginErrorBoundaryState
> {
  private alive = true;

  override state: PluginErrorBoundaryState = {
    hasError: false,
    errorMessage: '',
    busyAction: null,
    canDisable: false,
    canRollback: false,
    actionError: '',
  };

  static getDerivedStateFromError(error: unknown): Partial<PluginErrorBoundaryState> {
    const message = error instanceof Error ? error.message : String(error ?? '');
    return {
      hasError: true,
      errorMessage: message.slice(0, 240),
      busyAction: null,
      actionError: '',
    };
  }

  override componentDidMount(): void {
    this.alive = true;
  }

  override componentWillUnmount(): void {
    this.alive = false;
  }

  override componentDidUpdate(prevProps: PluginErrorBoundaryProps): void {
    if (
      this.state.hasError
      && (prevProps.resetKey !== this.props.resetKey || prevProps.pluginId !== this.props.pluginId)
    ) {
      this.setState({
        hasError: false,
        errorMessage: '',
        busyAction: null,
        canDisable: false,
        canRollback: false,
        actionError: '',
      });
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[PluginErrorBoundary:${this.props.pluginId}]`, error, info.componentStack);
    if (import.meta.env.MODE === 'app-store' || !isTauriApp()) return;
    void import('../../lib/native/pluginHost')
      .then(({ getNativePluginRuntime, getPluginDiagnosticsStore }) => {
        getPluginDiagnosticsStore().record({
          pluginId: this.props.pluginId,
          category: 'lifecycle',
          level: 'error',
          message: `UI render error: ${error.message || String(error)}`,
          meta: { errorCode: 'ui_crash' },
        });
        const record = getNativePluginRuntime()
          .getInstalled()
          .find((item) => item.manifest.id === this.props.pluginId);
        if (!this.alive || !record) return;
        this.setState({
          canDisable: record.enabled !== false,
          canRollback: record.hasBackup,
        });
      })
      .catch(() => {});
  }

  private handleRetry = () => {
    this.setState({
      hasError: false,
      errorMessage: '',
      busyAction: null,
      actionError: '',
    });
  };

  private handleDisable = async () => {
    if (import.meta.env.MODE === 'app-store' || !isTauriApp() || this.state.busyAction) return;
    this.setState({ busyAction: 'disable', actionError: '' });
    try {
      const host = await import('../../lib/native/pluginHost');
      await host.setPluginEnabled(this.props.pluginId, false);
      const runtime = host.getNativePluginRuntime();
      runtime.invalidate(this.props.pluginId);
      await runtime.refresh();
      if (!this.alive) return;
      this.setState({ busyAction: null, canDisable: false });
      this.props.onClose?.();
    } catch {
      if (this.alive) {
        this.setState({
          busyAction: null,
          actionError: translate('切换插件状态失败。'),
        });
      }
    }
  };

  private handleRollback = async () => {
    if (import.meta.env.MODE === 'app-store' || !isTauriApp() || this.state.busyAction) return;
    this.setState({ busyAction: 'rollback', actionError: '' });
    try {
      const host = await import('../../lib/native/pluginHost');
      await host.rollbackPlugin(this.props.pluginId);
      const runtime = host.getNativePluginRuntime();
      runtime.invalidate(this.props.pluginId);
      await runtime.refresh();
      if (!this.alive) return;
      this.setState({
        hasError: false,
        errorMessage: '',
        busyAction: null,
        canRollback: false,
        actionError: '',
      });
    } catch {
      if (this.alive) {
        this.setState({
          busyAction: null,
          actionError: translate('恢复上一版本失败。'),
        });
      }
    }
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const { pluginId, pluginName, variant = 'page', onClose } = this.props;
    const { errorMessage, busyAction, canDisable, canRollback, actionError } = this.state;
    const displayName = pluginName?.trim() || pluginId;

    const card = (
      <div
        role="alert"
        className={`w-full rounded-2xl border border-[var(--plip-border)] bg-[var(--plip-surface)] p-4 text-left shadow-[var(--plip-shadow)] ${
          variant === 'section' ? '' : 'max-w-md'
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-[var(--plip-ink)]">
              {translate('插件「{name}」运行异常', { name: displayName })}
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              {translate('已隔离此故障，不影响阅读和其他功能。')}
            </p>
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label={translate('关闭')}
              className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
            >
              <X className="size-4" aria-hidden="true" />
            </button>
          )}
        </div>

        {errorMessage && (
          <p className="mt-2.5 truncate rounded-lg bg-[var(--plip-surface-muted)] px-2.5 py-1.5 font-mono text-[11px] text-[var(--plip-ink-muted)]">
            {errorMessage}
          </p>
        )}

        {actionError && (
          <p className="mt-2 text-[11px] text-[var(--plip-danger)]">{actionError}</p>
        )}

        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busyAction !== null}
            onClick={this.handleRetry}
            className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--plip-accent)] px-3 text-xs font-medium text-white transition hover:opacity-90 disabled:opacity-50"
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            <span>{translate('重试')}</span>
          </button>

          {canRollback && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void this.handleRollback()}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--plip-surface-muted)] px-3 text-xs font-medium text-[var(--plip-ink)] transition hover:bg-[var(--plip-surface-hover)] disabled:opacity-50"
            >
              <span>{translate('恢复上一版本')}</span>
            </button>
          )}

          {canDisable && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void this.handleDisable()}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--plip-danger-soft)] px-3 text-xs font-medium text-[var(--plip-danger)] transition hover:opacity-85 disabled:opacity-50"
            >
              <span>{translate('停用此插件')}</span>
            </button>
          )}

          {onClose && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={onClose}
              className="inline-flex h-8 cursor-pointer items-center rounded-lg px-2.5 text-xs font-medium text-[var(--plip-ink-soft)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-50"
            >
              {translate('关闭')}
            </button>
          )}
        </div>
      </div>
    );

    if (variant === 'section') {
      return card;
    }

    if (variant === 'drawer') {
      return (
        <div
          className="fixed inset-0 z-[70] flex items-center justify-center bg-black/25 p-4 backdrop-blur-[1px]"
          onClick={onClose}
        >
          <div className="w-full max-w-md" onClick={(event) => event.stopPropagation()}>
            {card}
          </div>
        </div>
      );
    }

    return (
      <div className="flex h-full min-h-0 flex-1 items-center justify-center p-6">
        {card}
      </div>
    );
  }
}
