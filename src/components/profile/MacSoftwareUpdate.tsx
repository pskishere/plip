import { translate } from '../../lib/i18n';
import type { MacUpdate } from '../../hooks/useMacUpdate';
import { RefreshCw } from '../icons/IconfontIcons';
import { SettingsHeading } from './SettingsHeading';

export function MacSoftwareUpdate({ update, notice = false }: { update: MacUpdate; notice?: boolean }) {
  const { phase, currentVersion, percent, dismissed } = update;
  const installing = phase === 'installing';
  const downloading = phase === 'downloading';
  const hasInstall = phase === 'ready' || phase === 'installFailed' || phase === 'restart';
  const showNotice = !dismissed && (hasInstall || installing || downloading || phase === 'downloadFailed');
  if (!currentVersion || (notice && !showNotice)) return null;
  const status = {
    idle: '', checking: translate('正在检查更新…'), current: translate('已是最新版本。'),
    downloading: percent === null ? translate('正在下载更新…') : translate('更新进度 {percent}%', { percent }),
    ready: translate(dismissed ? '更新已下载，随时可以安装。' : '更新已下载，空闲时自动安装并重启。'),
    installing: translate('正在安装更新…'),
    checkFailed: translate('暂时无法获取更新信息。'),
    downloadFailed: translate('更新未能下载，请重试。'),
    installFailed: translate('更新未能安装，请重试。'),
    restart: translate('更新已安装，重启后生效。'),
  }[phase];
  const action = phase === 'restart' ? translate('重启应用')
    : phase === 'installFailed' || phase === 'downloadFailed' ? translate('重试')
    : hasInstall ? translate('更新并重启') : translate('检查更新');
  const version = <span className="ml-1.5 text-xs font-normal whitespace-nowrap text-[var(--plip-ink-soft)]">v{currentVersion}</span>;
  return (
    <section aria-label={notice ? translate('软件更新') : undefined} aria-labelledby={notice ? undefined : 'profile-update-title'} className={notice
      ? 'fixed bottom-5 right-5 z-[85] flex max-w-[calc(100%-2.5rem)] flex-wrap items-center gap-3 rounded-xl bg-[var(--plip-surface)] p-4 shadow-lg'
      : 'plip-settings-section flex flex-wrap items-center justify-between gap-x-4 gap-y-2'}>
      <div className="min-w-0">
        {notice ? (
          <p className="text-sm font-semibold">{translate('软件更新')}{version}</p>
        ) : (
          <SettingsHeading id="profile-update-title" icon={RefreshCw}>{translate('软件更新')}{version}</SettingsHeading>
        )}
        <p role="status" aria-live="polite" className={`empty:hidden text-xs text-[var(--plip-ink-soft)] ${notice ? '' : 'mt-1 ms-6'}`}>{status}</p>
      </div>
      <div className="flex items-center gap-2">
        {!dismissed && (downloading || phase === 'ready' || (notice && !installing)) && <button type="button" onClick={update.dismiss} className="px-2 py-1 text-xs text-[var(--plip-ink-soft)]">{translate('稍后安装')}</button>}
        {!downloading && !installing && <button type="button" disabled={phase === 'checking'} onClick={hasInstall ? update.install : update.checkNow}
          className="min-h-9 rounded-lg bg-[var(--plip-accent-soft)] px-3 py-1.5 text-xs font-semibold text-[var(--plip-accent)] enabled:cursor-pointer disabled:opacity-50 pointer-coarse:min-h-11">
          {action}
        </button>}
      </div>
    </section>
  );
}
