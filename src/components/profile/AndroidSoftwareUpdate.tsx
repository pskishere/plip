import type { AndroidUpdate } from '../../hooks/useAndroidUpdate';
import { formatAppVersion } from '../../lib/appVersion';
import { translate } from '../../lib/i18n';
import { Badge } from '../common/Badge';
import { RefreshCw, Sparkles, X } from '../icons/IconfontIcons';

export function AndroidSoftwareUpdate({ update, notice = false, embedded = false }: { update: AndroidUpdate; notice?: boolean; embedded?: boolean }) {
  const { info, state, percent, dismissed, notesPreview } = update;
  if (!info) return null;

  const { phase, release } = state;
  const showNotice = Boolean(release) && !dismissed;
  if (notice && !showNotice) return null;

  const releaseLabel = release
    ? formatAppVersion(release.version, release.build, { prefixV: false })
    : '';
  const releaseBadge = release
    ? formatAppVersion(release.version, release.build)
    : '';
  const status = !info.canUpdate ? translate('当前构建不支持应用内更新。') : {
    idle: '',
    checking: translate('正在检查更新…'),
    current: translate('已是最新版本。'),
    available: releaseLabel ? translate('发现新版本 {version}', { version: releaseLabel }) : '',
    downloading: percent === null ? translate('正在下载更新…') : translate('更新进度 {percent}%', { percent }),
    ready: translate('更新已下载，随时可以安装。'),
    installing: translate('正在打开系统安装界面…'),
    permission: translate('请允许 Plip 安装应用，返回后再点「安装更新」。'),
    installer: translate('请在系统界面确认安装更新。'),
    checkFailed: translate('暂时无法获取更新信息。'),
    downloadFailed: translate('更新未能下载，请重试。'),
    installFailed: translate('更新未能安装，请重试。'),
    signatureMismatch: translate('安装包签名与当前版本不一致，请先备份数据并卸载旧包后重新安装。'),
  }[phase];
  const busy = phase === 'checking' || phase === 'downloading' || phase === 'installing';
  const downloading = phase === 'downloading';
  const isSignatureMismatch = phase === 'signatureMismatch';
  const needsInstaller =
    phase === 'ready' || phase === 'installing' || phase === 'permission' || phase === 'installer' || phase === 'installFailed';
  const retryCheck = phase === 'downloadFailed' || phase === 'checkFailed';
  const action = isSignatureMismatch
    ? update.openDownload
    : needsInstaller
      ? update.install
      : release && !retryCheck
        ? update.download
        : update.checkNow;
  const actionLabel = isSignatureMismatch
    ? translate('前往下载')
    : needsInstaller
      ? translate(phase === 'installFailed' ? '重试' : '安装更新')
      : retryCheck
        ? translate('重试')
        : release
          ? translate('下载更新')
          : translate('检查更新');

  const progressBar = downloading ? (
    <div className="plip-set-prog mt-2 w-full">
      <div style={{ width: `${Math.max(8, percent ?? 12)}%` }} />
    </div>
  ) : null;

  if (notice) {
    return (
      <section
        aria-label={translate('发现新版本')}
        className="plip-motion-popover fixed inset-x-3.5 bottom-[calc(var(--plip-bottom-chrome-height,0px)+14px)] z-[var(--plip-z-toast)] flex flex-col gap-3 rounded-2xl bg-[var(--plip-surface)] p-4 shadow-[var(--plip-popover-shadow)] sm:inset-x-auto sm:bottom-5 sm:right-5 sm:w-[360px]"
      >
        <div className="flex items-start gap-2.5">
          <span
            aria-hidden="true"
            className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-xl bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]"
          >
            <Sparkles className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="text-[13.5px] font-semibold text-[var(--plip-ink)]">{translate('发现新版本')}</p>
              {releaseBadge && (
                <Badge tone="accent" size="sm" pill className="tabular-nums">
                  {releaseBadge}
                </Badge>
              )}
            </div>
            {notesPreview && phase === 'available' ? (
              <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-[var(--plip-ink-soft)]">
                {notesPreview}
              </p>
            ) : (
              <p role="status" aria-live="polite" className="mt-0.5 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
                {status}
              </p>
            )}
          </div>
          {phase !== 'installing' && (
            <button
              type="button"
              onClick={update.dismiss}
              aria-label={translate('关闭')}
              className="plip-close-button -mr-1 -mt-1 grid shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>
        {progressBar}
        <div className="flex items-center justify-end gap-2">
          {phase !== 'installing' && (
            <button
              type="button"
              onClick={update.dismiss}
              data-variant="ghost"
              data-size="sm"
              className="plip-btn plip-nav-hit relative"
            >
              {translate(phase === 'ready' ? '稍后安装' : '稍后')}
            </button>
          )}
          {info.canUpdate && !downloading && phase !== 'installing' && (
            <button
              type="button"
              disabled={busy}
              onClick={action}
              data-variant="primary"
              data-size="sm"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              {actionLabel}
            </button>
          )}
        </div>
      </section>
    );
  }

  return (
    <section
      className={embedded ? 'grid grid-cols-1 min-w-0 content-start gap-1 py-2.5' : 'plip-settings-card grid grid-cols-1 min-w-0 content-start gap-1 py-3'}
      aria-labelledby="profile-android-update-title"
    >
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h2 id="profile-android-update-title" className="plip-settings-module-title plip-settings-row-label">
          <RefreshCw className="plip-settings-row-icon" aria-hidden="true" />
          {translate('软件更新')}
          <span className="text-xs font-normal tabular-nums text-[var(--plip-ink-soft)]">
            {formatAppVersion(info.version, info.build)}
          </span>
          {releaseBadge && (
            <Badge tone="accent" size="sm" pill className="tabular-nums">
              {releaseBadge}
            </Badge>
          )}
        </h2>
        {info.canUpdate && (
          <button
            type="button"
            disabled={busy}
            onClick={action}
            data-variant="soft"
            data-size="sm"
            className="plip-btn plip-press-control plip-nav-hit relative"
          >
            {actionLabel}
          </button>
        )}
      </div>
      {(status || (notesPreview && release) || progressBar) && (
        <div className="grid grid-cols-1 gap-1.5 pl-[calc(var(--plip-settings-icon-size)+var(--plip-settings-column-gap))]">
          <p role="status" aria-live="polite" className="empty:hidden text-xs leading-relaxed text-[var(--plip-ink-soft)]">
            {status}
          </p>
          {notesPreview && release && (
            <p className="text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
              {notesPreview}
            </p>
          )}
          {progressBar}
        </div>
      )}
    </section>
  );
}
