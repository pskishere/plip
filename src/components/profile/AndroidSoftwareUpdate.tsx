import type { AndroidUpdate } from '../../hooks/useAndroidUpdate';
import { translate } from '../../lib/i18n';
import { RefreshCw } from '../icons/IconfontIcons';
import { SettingsModule } from './SettingsModule';

export function AndroidSoftwareUpdate({ update }: { update: AndroidUpdate }) {
  const { info, state } = update;
  if (!info) return null;

  const { phase, release } = state;
  const status = !info.canUpdate ? translate('当前构建不支持应用内更新。') : {
    idle: '',
    checking: translate('正在检查更新…'),
    current: translate('已是最新版本。'),
    available: release ? translate('发现新版本 {version}', { version: release.version }) : '',
    downloading: translate('正在下载更新…'),
    ready: translate('更新已下载，随时可以安装。'),
    installing: translate('正在打开系统安装界面…'),
    permission: translate('请允许 Plip 安装应用，返回后再点「安装更新」。'),
    installer: translate('请在系统界面确认安装更新。'),
    checkFailed: translate('暂时无法获取更新信息。'),
    downloadFailed: translate('更新未能下载，请重试。'),
    installFailed: translate('更新未能安装，请重试。'),
  }[phase];
  const busy = phase === 'checking' || phase === 'downloading' || phase === 'installing';
  const needsInstaller = phase === 'ready' || phase === 'installing' || phase === 'permission' || phase === 'installer';
  const retryCheck = phase === 'downloadFailed' || phase === 'checkFailed';
  const action = needsInstaller ? update.install : release && !retryCheck ? update.download : update.checkNow;
  const actionLabel = needsInstaller ? translate('安装更新')
    : retryCheck ? translate('重试') : release ? translate('下载更新') : translate('检查更新');

  return (
    <SettingsModule icon={RefreshCw} label={translate('软件更新')} titleId="profile-android-update-title"
      action={info.canUpdate && (
        <button type="button" disabled={busy} onClick={action}
          className="plip-press-control min-h-8 shrink-0 rounded-md bg-[var(--plip-accent-soft)] px-2.5 text-xs font-medium text-[var(--plip-accent)] enabled:cursor-pointer disabled:opacity-50 pointer-coarse:min-h-9">
          {actionLabel}
        </button>
      )}>
      <div className="space-y-1 text-xs text-[var(--plip-ink-soft)]">
        <p className="tabular-nums">v{info.version}</p>
        <p role="status" className="empty:hidden leading-relaxed">{status}</p>
      </div>
    </SettingsModule>
  );
}
