import { translate } from '../../lib/i18n';
import { formatAppVersion } from '../../lib/appVersion';
import type { MacUpdate } from '../../hooks/useMacUpdate';
import { Badge } from '../common/Badge';
import { Switch } from '../common/Switch';
import { RefreshCw, Sparkles, X } from '../icons/IconfontIcons';

export function MacSoftwareUpdate({ update, notice = false, embedded = false }: { update: MacUpdate; notice?: boolean; embedded?: boolean }) {
  const {
    phase,
    currentVersion,
    currentBuild,
    availableVersion,
    availableBuild,
    notesPreview,
    percent,
    dismissed,
    canUpdate,
    autoUpdate,
    autoRestart,
  } = update;
  const installing = phase === 'installing';
  const downloading = phase === 'downloading';
  const isAvailable = phase === 'available';
  const hasInstall = phase === 'ready' || phase === 'installFailed' || phase === 'restart';
  const showNotice = !dismissed && (isAvailable || hasInstall || installing || downloading || phase === 'downloadFailed');
  if (!currentVersion || (notice && !showNotice)) return null;

  const nextVersionLabel = availableVersion
    ? formatAppVersion(availableVersion, availableBuild)
    : '';

  const status = !canUpdate ? translate('当前构建不支持应用内更新。') : {
    idle: '',
    checking: translate('正在检查更新…'),
    current: translate('已是最新版本。'),
    available: nextVersionLabel
      ? translate('发现新版本 {version}', { version: nextVersionLabel })
      : translate('发现新版本'),
    downloading: percent === null ? translate('正在下载更新…') : translate('更新进度 {percent}%', { percent }),
    ready: translate(!autoUpdate || !autoRestart || dismissed ? '更新已下载，随时可以安装。' : '更新已下载，空闲时自动安装并重启。'),
    installing: translate('正在安装更新…'),
    checkFailed: translate('暂时无法获取更新信息。'),
    downloadFailed: translate('更新未能下载，请重试。'),
    installFailed: translate('更新未能安装，请重试。'),
    restart: translate('更新已安装，重启后生效。'),
  }[phase];

  const primaryAction = phase === 'restart'
    ? translate('重启应用')
    : phase === 'installFailed' || phase === 'downloadFailed'
      ? translate('重试')
      : isAvailable
        ? translate('下载更新')
        : hasInstall
          ? translate(autoRestart ? '更新并重启' : '安装更新')
          : translate('检查更新');

  const handlePrimaryClick = () => {
    if (hasInstall) {
      void update.install();
    } else if (isAvailable || phase === 'downloadFailed') {
      void update.download();
    } else {
      void update.checkNow();
    }
  };

  const controls = (
    <div className="flex shrink-0 items-center gap-2">
      {!dismissed && (isAvailable || downloading || phase === 'ready' || phase === 'downloadFailed') && (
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
      {canUpdate && !downloading && !installing && (
        <button
          type="button"
          disabled={phase === 'checking'}
          onClick={handlePrimaryClick}
          data-variant="primary"
          data-size="sm"
          className="plip-btn plip-press-control plip-nav-hit relative"
        >
          {primaryAction}
        </button>
      )}
    </div>
  );

  const progressBar = downloading ? (
    <div className="plip-set-prog mt-2 w-full">
      <div style={{ width: `${Math.max(8, percent ?? 12)}%` }} />
    </div>
  ) : null;

  const statusLine = (
    <p role="status" aria-live="polite" className="empty:hidden text-xs leading-relaxed text-[var(--plip-ink-soft)]">
      {status}
    </p>
  );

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
              {nextVersionLabel && (
                <Badge tone="accent" size="sm" pill className="tabular-nums">
                  {nextVersionLabel}
                </Badge>
              )}
            </div>
            {notesPreview && (isAvailable || phase === 'ready') ? (
              <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-[var(--plip-ink-soft)]">
                {notesPreview}
              </p>
            ) : (
              <div className="mt-0.5">{statusLine}</div>
            )}
          </div>
          {!installing && (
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
        <div className="flex items-center justify-between gap-2">
          {notesPreview && (isAvailable || phase === 'ready') ? (
            <span className="min-w-0 break-words text-[11.5px] text-[var(--plip-ink-muted)]">{status}</span>
          ) : (
            <span />
          )}
          {controls}
        </div>
      </section>
    );
  }

  return (
    <section
      className={embedded ? 'grid grid-cols-1 min-w-0 content-start gap-1 py-2.5' : 'plip-settings-card grid grid-cols-1 min-w-0 content-start gap-1 py-3'}
      aria-labelledby="profile-update-title"
    >
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h2 id="profile-update-title" className="plip-settings-module-title plip-settings-row-label">
          <RefreshCw className="plip-settings-row-icon" aria-hidden="true" />
          {translate('软件更新')}
          <span className="text-xs font-normal tabular-nums text-[var(--plip-ink-soft)]">
            {formatAppVersion(currentVersion, currentBuild)}
          </span>
          {nextVersionLabel && update.hasUpdate && (
            <Badge tone="accent" size="sm" pill className="tabular-nums">
              {nextVersionLabel}
            </Badge>
          )}
        </h2>
        <div className="flex shrink-0 items-center gap-2">
          {canUpdate && !downloading && !installing && (
            <button
              type="button"
              disabled={phase === 'checking'}
              onClick={handlePrimaryClick}
              data-variant="soft"
              data-size="sm"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              {primaryAction}
            </button>
          )}
        </div>
      </div>
      <div className="grid grid-cols-1 gap-1.5 pl-[calc(var(--plip-settings-icon-size)+var(--plip-settings-column-gap))]">
        {statusLine}
        {notesPreview && update.hasUpdate && (
          <p className="text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
            {notesPreview}
          </p>
        )}
        {progressBar}
        <div>
          <label className="flex min-h-8 cursor-pointer items-center justify-between gap-3 text-xs text-[var(--plip-ink)] pointer-coarse:min-h-9">
            {translate('自动更新')}
            <Switch checked={autoUpdate} disabled={installing} onCheckedChange={update.setAutoUpdate} />
          </label>
          <label className="flex min-h-8 cursor-pointer items-center justify-between gap-3 text-xs text-[var(--plip-ink)] pointer-coarse:min-h-9">
            {translate('自动重启')}
            <Switch checked={autoRestart} disabled={installing} onCheckedChange={update.setAutoRestart} />
          </label>
        </div>
      </div>
    </section>
  );
}
