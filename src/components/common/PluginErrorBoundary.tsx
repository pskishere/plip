import { Component, type ErrorInfo, type ReactNode } from 'react';
import { translate } from '../../lib/i18n';
import { isTauriApp } from '../../lib/native/tauriBridge';
import {
  checkForPwaUpdate,
  getPwaSnapshot,
  isDynamicImportError,
  reloadToLatestApp,
  subscribePwaSnapshot,
} from '../../lib/pwa';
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
  isChunkError: boolean;
  pwaUpdateAvailable: boolean;
  errorMessage: string;
  busyAction: 'disable' | 'reload' | null;
  canDisable: boolean;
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
  private unsubscribePwa: (() => void) | null = null;

  override state: PluginErrorBoundaryState = {
    hasError: false,
    isChunkError: false,
    pwaUpdateAvailable: false,
    errorMessage: '',
    busyAction: null,
    canDisable: false,
    actionError: '',
  };

  static getDerivedStateFromError(error: unknown): Partial<PluginErrorBoundaryState> {
    const message = error instanceof Error ? error.message : String(error ?? '');
    const isChunkError = isDynamicImportError(error);
    return {
      hasError: true,
      isChunkError,
      pwaUpdateAvailable: isChunkError && getPwaSnapshot().updateAvailable,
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
    this.clearPwaSubscription();
  }

  private clearPwaSubscription(): void {
    if (this.unsubscribePwa) {
      this.unsubscribePwa();
      this.unsubscribePwa = null;
    }
  }

  override componentDidUpdate(prevProps: PluginErrorBoundaryProps): void {
    if (
      this.state.hasError
      && (prevProps.resetKey !== this.props.resetKey || prevProps.pluginId !== this.props.pluginId)
    ) {
      this.clearPwaSubscription();
      this.setState({
        hasError: false,
        isChunkError: false,
        pwaUpdateAvailable: false,
        errorMessage: '',
        busyAction: null,
        canDisable: false,
        actionError: '',
      });
    }
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[PluginErrorBoundary:${this.props.pluginId}]`, error, info.componentStack);
    if (isDynamicImportError(error)) {
      if (!isTauriApp()) {
        this.clearPwaSubscription();
        this.unsubscribePwa = subscribePwaSnapshot(() => {
          if (!this.alive) return;
          const nextAvailable = getPwaSnapshot().updateAvailable;
          if (nextAvailable !== this.state.pwaUpdateAvailable) {
            this.setState({ pwaUpdateAvailable: nextAvailable });
          }
        });
        if (typeof navigator === 'undefined' || navigator.onLine !== false) {
          void checkForPwaUpdate();
        }
      }
      return;
    }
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
        });
      })
      .catch(() => {});
  }

  private handleRetry = () => {
    this.clearPwaSubscription();
    this.setState({
      hasError: false,
      isChunkError: false,
      pwaUpdateAvailable: false,
      errorMessage: '',
      busyAction: null,
      actionError: '',
    });
  };

  private handleReload = () => {
    if (this.state.busyAction) return;
    this.setState({ busyAction: 'reload', actionError: '' });
    void reloadToLatestApp().finally(() => {
      if (this.alive) {
        this.setState({ busyAction: null });
      }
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

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    const { pluginId, pluginName, variant = 'page', onClose } = this.props;
    const { isChunkError, pwaUpdateAvailable, errorMessage, busyAction, canDisable, actionError } = this.state;
    const displayName = pluginName?.trim() || pluginId;
    const title = isChunkError
      ? translate('页面资源已更新')
      : translate('插件「{name}」运行异常', { name: displayName });
    const description = isChunkError
      ? translate('应用已发布新版本或网络暂时中断，刷新页面即可恢复。')
      : translate('已隔离此故障，不影响阅读和其他功能。');

    const card = (
      <div
        role="alert"
        className={`w-full rounded-2xl bg-[var(--plip-surface)] p-4 text-left ${
          variant === 'drawer'
            ? 'max-w-md shadow-[var(--plip-modal-shadow)]'
            : variant === 'section'
              ? 'shadow-[var(--plip-settings-card-shadow)]'
              : 'max-w-md shadow-[var(--plip-settings-card-shadow)]'
        }`}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-[var(--plip-ink)]">
              {title}
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              {description}
            </p>
          </div>
          {onClose && (
            <button
              type="button"
              onClick={onClose}
              aria-label={translate('关闭')}
              className="plip-close-button grid shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>

        {!isChunkError && errorMessage && (
          <p className="mt-2.5 break-all rounded-lg bg-[var(--plip-surface-muted)] px-2.5 py-1.5 font-mono text-[11px] leading-relaxed text-[var(--plip-ink-muted)]">
            {errorMessage}
          </p>
        )}

        {actionError && (
          <p className="mt-2 text-[11px] text-[var(--plip-danger)]">{actionError}</p>
        )}

        <div className="mt-3.5 flex flex-wrap items-center gap-2">
          {isChunkError ? (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={this.handleReload}
              data-variant="primary"
              data-size="md"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              <span>
                {busyAction === 'reload'
                  ? translate('正在应用更新…')
                  : translate(pwaUpdateAvailable ? '刷新更新' : '刷新页面')}
              </span>
            </button>
          ) : (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={this.handleRetry}
              data-variant="primary"
              data-size="md"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              <RotateCcw className="size-3.5" aria-hidden="true" />
              <span>{translate('重试')}</span>
            </button>
          )}

          {!isChunkError && canDisable && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={() => void this.handleDisable()}
              data-variant="danger"
              data-size="md"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              <span>{translate('停用此插件')}</span>
            </button>
          )}

          {onClose && (
            <button
              type="button"
              disabled={busyAction !== null}
              onClick={onClose}
              data-variant="secondary"
              data-size="md"
              className="plip-btn plip-press-control plip-nav-hit relative"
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
          className="fixed inset-0 z-[var(--plip-z-modal,70)] flex items-center justify-center bg-[var(--plip-modal-scrim)] p-4"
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
