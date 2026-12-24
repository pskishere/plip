import { translate } from '../../lib/i18n';
import type { MacUpdate } from '../../hooks/useMacUpdate';
import { RefreshCw } from '../icons/IconfontIcons';

export function MacSoftwareUpdate({ update, notice = false }: { update: MacUpdate; notice?: boolean }) {
  const { phase, currentVersion, percent, dismissed, canUpdate, autoUpdate, autoRestart } = update;
  const installing = phase === 'installing';
  const downloading = phase === 'downloading';
  const hasInstall = phase === 'ready' || phase === 'installFailed' || phase === 'restart';
  const showNotice = !dismissed && (hasInstall || installing || downloading || phase === 'downloadFailed');
  if (!currentVersion || (notice && !showNotice)) return null;
  const status = !canUpdate ? translate('当前构建不支持应用内更新。') : {
    idle: '', checking: translate('正在检查更新…'), current: translate('已是最新版本。'),
    downloading: percent === null ? translate('正在下载更新…') : translate('更新进度 {percent}%', { percent }),
    ready: translate(!autoUpdate || !autoRestart || dismissed ? '更新已下载，随时可以安装。' : '更新已下载，空闲时自动安装并重启。'),
    installing: translate('正在安装更新…'),
    checkFailed: translate('暂时无法获取更新信息。'),
    downloadFailed: translate('更新未能下载，请重试。'),
    installFailed: translate('更新未能安装，请重试。'),
    restart: translate('更新已安装，重启后生效。'),
  }[phase];
  const action = phase === 'restart' ? translate('重启应用')
    : phase === 'installFailed' || phase === 'downloadFailed' ? translate('重试')
    : hasInstall ? translate(autoRestart ? '更新并重启' : '安装更新') : translate('检查更新');
  const controls = (
    <div className="flex shrink-0 items-center gap-2">
      {!dismissed && (downloading || phase === 'ready') && (
        <button type="button" onClick={update.dismiss} className="text-xs text-[var(--plip-ink-soft)]">
          {translate('稍后安装')}
        </button>
      )}
      {canUpdate && !downloading && !installing && (
        <button type="button" disabled={phase === 'checking'} onClick={hasInstall ? update.install : update.checkNow}
          className="plip-press-control min-h-7 rounded-md bg-[var(--plip-accent-soft)] px-2 text-xs font-medium text-[var(--plip-accent)] enabled:cursor-pointer disabled:opacity-50 pointer-coarse:min-h-9">
          {action}
        </button>
      )}
    </div>
  );
  const statusLine = (
    <p role="status" aria-live="polite" className="empty:hidden text-xs leading-relaxed text-[var(--plip-ink-soft)]">
      {status}
    </p>
  );
  if (notice) {
    return (
      <section aria-label={translate('软件更新')}
        className="fixed bottom-5 right-5 z-[85] flex max-w-[calc(100%-2.5rem)] flex-wrap items-center gap-3 rounded-xl bg-[var(--plip-surface)] p-4 shadow-lg">
        <div className="min-w-0">
          <p className="text-sm font-semibold">{translate('软件更新')}</p>
          {statusLine}
        </div>
        {controls}
      </section>
    );
  }

  return (
    <section className="plip-settings-card grid min-w-0 content-start gap-2 py-3" aria-labelledby="profile-update-title">
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h2 id="profile-update-title" className="plip-settings-module-title plip-settings-row-label">
          <RefreshCw className="plip-settings-row-icon" aria-hidden="true" />
          {translate('软件更新')}
          <span className="text-xs font-normal tabular-nums text-[var(--plip-ink-soft)]">v{currentVersion}</span>
        </h2>
        {controls}
      </div>
      {statusLine}
      <div>
        <label className="flex min-h-8 cursor-pointer items-center justify-between gap-3 border-0 text-xs text-[var(--plip-ink)] pointer-coarse:min-h-11">
          {translate('自动更新')}
          <input type="checkbox" role="switch" className="plip-setting-switch plip-update-switch shrink-0" checked={autoUpdate}
            disabled={installing} onChange={event => update.setAutoUpdate(event.currentTarget.checked)} />
        </label>
        <label className="flex min-h-8 cursor-pointer items-center justify-between gap-3 border-0 text-xs text-[var(--plip-ink)] pointer-coarse:min-h-11">
          {translate('自动重启')}
          <input type="checkbox" role="switch" className="plip-setting-switch plip-update-switch shrink-0" checked={autoRestart}
            disabled={installing} onChange={event => update.setAutoRestart(event.currentTarget.checked)} />
        </label>
      </div>
    </section>
  );
}
