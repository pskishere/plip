import { useEffect, useMemo, useRef, useState } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import {
  formatPluginDiagnosticsReport,
  type PluginDiagnosticCategory,
  type PluginDiagnosticEntry,
} from '../../core/plugins/pluginDiagnostics';
import {
  isFeaturePluginManifest,
  resolvePluginDisplayName,
} from '../../core/plugins/sourceProtocol';
import {
  getNativePluginRuntime,
  getPluginDiagnosticsStore,
  type InstalledPluginInfo,
} from '../../lib/native/pluginHost';
import { Drawer, DrawerHeader } from '../common/Drawer';
import {
  Check,
  Copy,
  RefreshCw,
  RotateCcw,
  SquareTerminal,
  Trash2,
} from '../icons/IconfontIcons';

type DiagnosticsFilter = 'all' | 'log' | 'call' | 'http' | 'error';

export interface PluginDiagnosticsDrawerProps {
  plugin: InstalledPluginInfo;
  featureLoadError?: string;
  onClose: () => void;
}

function formatEntryTime(timestamp: number): string {
  const date = new Date(timestamp);
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  const ms = String(date.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms}`;
}

function formatCategoryBadge(category: PluginDiagnosticCategory): string {
  if (category === 'log') return 'LOG';
  if (category === 'call') return 'CALL';
  if (category === 'http') return 'HTTP';
  return 'SYS';
}

function levelBadgeClass(entry: PluginDiagnosticEntry): string {
  if (entry.level === 'error') {
    return 'bg-[var(--plip-danger-soft)] text-[var(--plip-danger)]';
  }
  if (entry.level === 'warn') {
    return 'bg-amber-500/15 text-amber-700 dark:text-amber-300';
  }
  if (entry.category === 'http') {
    return 'bg-sky-500/12 text-sky-700 dark:text-sky-300';
  }
  if (entry.category === 'call') {
    return 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300';
  }
  return 'bg-[var(--plip-surface)] text-[var(--plip-ink-muted)]';
}

/**
 * Live per-plugin diagnostics & log viewer showing sandbox health, exported methods,
 * redacted host.log / method-call / HTTP telemetry, Worker restart, and report export.
 */
export function PluginDiagnosticsDrawer({
  plugin,
  featureLoadError,
  onClose,
}: PluginDiagnosticsDrawerProps) {
  const locale = useLocale();
  const { manifest } = plugin;
  const enabled = plugin.enabled !== false;
  const isFeature = isFeaturePluginManifest(manifest);
  const displayName = resolvePluginDisplayName(manifest, locale);

  const [filter, setFilter] = useState<DiagnosticsFilter>('all');
  const [tick, setTick] = useState(0);
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState('');
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const runtime = getNativePluginRuntime();
    const store = getPluginDiagnosticsStore();
    const bump = () => setTick((value) => value + 1);
    const unsubRuntime = runtime.subscribe(bump);
    const unsubDiag = store.subscribePlugin(manifest.id, bump);
    return () => {
      unsubRuntime();
      unsubDiag();
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, [manifest.id]);

  const runtime = getNativePluginRuntime();
  const store = getPluginDiagnosticsStore();

  const snapshot = useMemo(() => {
    const health = runtime.getHealth(manifest.id);
    const consecutiveFailures = runtime.getConsecutiveFailures(manifest.id);
    const maxFailures = runtime.getMaxFailures();
    const exportedMethods = runtime.getExportedMethods(manifest.id);
    const summary = store.getSummary(manifest.id);
    const allEntries = store.getEntries(manifest.id);
    const filtered = (
      filter === 'all'
        ? allEntries
        : filter === 'error'
          ? allEntries.filter((item) => item.level === 'error' || item.level === 'warn')
          : allEntries.filter((item) => item.category === filter)
    ).slice().reverse();
    return {
      health,
      consecutiveFailures,
      maxFailures,
      exportedMethods,
      summary,
      allEntries,
      filtered,
    };
  }, [filter, manifest.id, runtime, store, tick]);

  const handleRestartSandbox = () => {
    runtime.invalidate(manifest.id);
    setNotice(translate('已重启插件沙箱，下次调用时将重新加载。'));
  };

  const handleResetHealth = () => {
    runtime.resetHealth(manifest.id);
    setNotice(translate('已解除熔断暂停状态。'));
  };

  const handleClear = () => {
    store.clear(manifest.id);
    setNotice('');
  };

  const handleCopyReport = async () => {
    const report = formatPluginDiagnosticsReport({
      pluginId: manifest.id,
      pluginName: displayName,
      version: manifest.version,
      kind: isFeature ? 'feature' : 'source',
      enabled,
      health: isFeature ? undefined : snapshot.health,
      consecutiveFailures: isFeature ? undefined : snapshot.consecutiveFailures,
      maxFailures: isFeature ? undefined : snapshot.maxFailures,
      exportedMethods: isFeature ? undefined : snapshot.exportedMethods,
      featureError: featureLoadError,
      entries: snapshot.allEntries,
    });
    try {
      await navigator.clipboard.writeText(report);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setNotice(translate('复制失败，请检查剪贴板权限。'));
    }
  };

  const healthLabel =
    snapshot.health === 'ready'
      ? translate('运行中')
      : snapshot.health === 'tripped'
        ? translate('已熔断')
        : translate('待机');

  const healthClass =
    snapshot.health === 'ready'
      ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
      : snapshot.health === 'tripped'
        ? 'bg-[var(--plip-danger-soft)] text-[var(--plip-danger)]'
        : 'bg-[var(--plip-surface)] text-[var(--plip-ink-muted)]';

  return (
    <Drawer label={translate('插件诊断')} width="sm:max-w-lg" onClose={onClose}>
      <DrawerHeader
        title={`${displayName} · ${translate('插件诊断')}`}
        icon={<SquareTerminal className="size-4 text-[var(--plip-accent)]" aria-hidden="true" />}
        onClose={onClose}
      />

      <div className="flex min-h-0 flex-1 flex-col">
        <div className="space-y-3 border-b border-[var(--plip-border)]/70 px-4 py-3 text-xs">
          {/* Status overview */}
          <div className="rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/35 p-3 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <code className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--plip-ink)]">
                  {manifest.id}
                </code>
                <span className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
                  v{manifest.version}
                </span>
                {!enabled ? (
                  <span className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--plip-ink-muted)]">
                    {translate('已停用')}
                  </span>
                ) : isFeature ? (
                  <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                    featureLoadError
                      ? 'bg-[var(--plip-danger-soft)] text-[var(--plip-danger)]'
                      : 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                  }`}>
                    {featureLoadError ? translate('加载异常') : translate('运行中')}
                  </span>
                ) : (
                  <span className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${healthClass}`}>
                    {healthLabel}
                  </span>
                )}
              </div>

              {!isFeature && (
                <span className="text-[10.5px] tabular-nums text-[var(--plip-ink-muted)]">
                  {translate('连续失败：{count}/{max}', {
                    count: snapshot.consecutiveFailures,
                    max: snapshot.maxFailures,
                  })}
                </span>
              )}
            </div>

            {featureLoadError && (
              <p role="alert" className="rounded-lg bg-[var(--plip-danger-soft)] px-2.5 py-1.5 font-mono text-[11px] break-all text-[var(--plip-danger)]">
                {featureLoadError}
              </p>
            )}

            {/* Metrics */}
            <div className="grid grid-cols-2 gap-1.5 pt-0.5 sm:grid-cols-4">
              <div className="rounded-lg bg-[var(--plip-surface)] px-2 py-1.5">
                <div className="text-[10px] text-[var(--plip-ink-muted)]">{translate('调用')}</div>
                <div className="mt-0.5 text-xs font-semibold tabular-nums text-[var(--plip-ink)]">
                  {snapshot.summary.calls}
                </div>
              </div>
              <div className="rounded-lg bg-[var(--plip-surface)] px-2 py-1.5">
                <div className="text-[10px] text-[var(--plip-ink-muted)]">{translate('平均耗时')}</div>
                <div className="mt-0.5 text-xs font-semibold tabular-nums text-[var(--plip-ink)]">
                  {snapshot.summary.avgCallMs !== null ? `${snapshot.summary.avgCallMs}ms` : '—'}
                </div>
              </div>
              <div className="rounded-lg bg-[var(--plip-surface)] px-2 py-1.5">
                <div className="text-[10px] text-[var(--plip-ink-muted)]">{translate('网络请求')}</div>
                <div className="mt-0.5 text-xs font-semibold tabular-nums text-[var(--plip-ink)]">
                  {snapshot.summary.httpRequests}
                </div>
              </div>
              <div className="rounded-lg bg-[var(--plip-surface)] px-2 py-1.5">
                <div className="text-[10px] text-[var(--plip-ink-muted)]">{translate('异常')}</div>
                <div className={`mt-0.5 text-xs font-semibold tabular-nums ${
                  snapshot.summary.errors > 0 ? 'text-[var(--plip-danger)]' : 'text-[var(--plip-ink)]'
                }`}>
                  {snapshot.summary.errors}
                </div>
              </div>
            </div>

            {/* Exported methods */}
            {!isFeature && (
              <div className="pt-0.5">
                <div className="mb-1 text-[10px] font-medium text-[var(--plip-ink-muted)]">
                  {translate('已导出方法')}
                </div>
                {snapshot.exportedMethods.length > 0 ? (
                  <div className="flex flex-wrap gap-1">
                    {snapshot.exportedMethods.map((method) => (
                      <code
                        key={method}
                        className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--plip-ink-soft)]"
                      >
                        {method}
                      </code>
                    ))}
                  </div>
                ) : (
                  <p className="text-[10.5px] text-[var(--plip-ink-muted)]">
                    {translate('沙箱尚未启动，首次调用该插件时会自动加载。')}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Action bar */}
          <div className="flex flex-wrap items-center gap-1.5">
            {!isFeature && snapshot.health === 'tripped' && (
              <button
                type="button"
                onClick={handleResetHealth}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-danger-soft)] px-2.5 text-[11px] font-medium text-[var(--plip-danger)] transition hover:opacity-85"
              >
                <RotateCcw className="size-3" aria-hidden="true" />
                <span>{translate('重置插件状态')}</span>
              </button>
            )}
            {!isFeature && (
              <button
                type="button"
                disabled={snapshot.health === 'idle'}
                onClick={handleRestartSandbox}
                className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-[11px] font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-45"
              >
                <RefreshCw className="size-3" aria-hidden="true" />
                <span>{translate('重启沙箱')}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void handleCopyReport()}
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-[11px] font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent)] hover:text-white"
            >
              {copied ? (
                <Check className="size-3" aria-hidden="true" />
              ) : (
                <Copy className="size-3" aria-hidden="true" />
              )}
              <span>{copied ? translate('已复制') : translate('复制诊断报告')}</span>
            </button>
            <button
              type="button"
              disabled={snapshot.summary.total === 0}
              onClick={handleClear}
              className="ms-auto inline-flex h-7 cursor-pointer items-center gap-1 rounded-lg px-2 text-[11px] font-medium text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] disabled:opacity-40"
            >
              <Trash2 className="size-3" aria-hidden="true" />
              <span>{translate('清空日志')}</span>
            </button>
          </div>

          {notice && (
            <p role="status" className="text-[11px] text-[var(--plip-accent)]">
              {notice}
            </p>
          )}

          {/* Filter pills */}
          <div className="flex flex-wrap items-center gap-1.5">
            {([
              { id: 'all' as DiagnosticsFilter, label: translate('全部') },
              { id: 'log' as DiagnosticsFilter, label: translate('日志') },
              { id: 'call' as DiagnosticsFilter, label: translate('调用') },
              { id: 'http' as DiagnosticsFilter, label: translate('网络') },
              { id: 'error' as DiagnosticsFilter, label: translate('异常') },
            ]).map((pill) => {
              const active = filter === pill.id;
              return (
                <button
                  key={pill.id}
                  type="button"
                  onClick={() => setFilter(pill.id)}
                  className={`h-6 cursor-pointer rounded-full px-2.5 text-[11px] font-medium transition-colors ${
                    active
                      ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                      : 'bg-[var(--plip-surface-muted)]/60 text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]'
                  }`}
                >
                  {pill.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Log stream */}
        <div
          data-keyboard-scroll=""
          className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-3"
        >
          {snapshot.filtered.length === 0 ? (
            <div className="rounded-xl bg-[var(--plip-surface-muted)]/40 px-3 py-8 text-center text-xs leading-relaxed text-[var(--plip-ink-muted)]">
              {translate('暂无诊断记录。使用该插件后，这里的日志、调用耗时与网络状态会实时更新。')}
            </div>
          ) : (
            <div className="space-y-1.5">
              {snapshot.filtered.map((entry) => (
                <div
                  key={entry.id}
                  className="rounded-lg border border-[var(--plip-border)]/60 bg-[var(--plip-surface-muted)]/25 px-2.5 py-2"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-[10px] tabular-nums text-[var(--plip-ink-muted)]">
                      {formatEntryTime(entry.timestamp)}
                    </span>
                    <span className={`rounded px-1.5 py-0.5 font-mono text-[9.5px] font-semibold ${levelBadgeClass(entry)}`}>
                      {formatCategoryBadge(entry.category)}
                    </span>
                    {typeof entry.meta?.status === 'number' && (
                      <span className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 font-mono text-[9.5px] tabular-nums text-[var(--plip-ink-soft)]">
                        HTTP {entry.meta.status}
                      </span>
                    )}
                    {typeof entry.meta?.durationMs === 'number' && (
                      <span className="rounded bg-[var(--plip-surface)] px-1.5 py-0.5 font-mono text-[9.5px] tabular-nums text-[var(--plip-ink-muted)]">
                        {entry.meta.durationMs}ms
                      </span>
                    )}
                    {entry.meta?.errorCode && (
                      <span className="rounded bg-[var(--plip-danger-soft)] px-1.5 py-0.5 font-mono text-[9.5px] text-[var(--plip-danger)]">
                        {entry.meta.errorCode}
                      </span>
                    )}
                  </div>
                  <p className="mt-1 break-words font-mono text-[11px] leading-relaxed text-[var(--plip-ink)]">
                    {entry.message}
                  </p>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="shrink-0 border-t border-[var(--plip-border)]/70 px-4 py-2 text-[10.5px] leading-relaxed text-[var(--plip-ink-muted)]">
          {translate('诊断日志仅保存在当前会话内存中并已自动脱敏，不包含密码、Cookie、密钥或私密书内容。')}
        </div>
      </div>
    </Drawer>
  );
}
