import type { ReleaseUpdateNotice } from '../../hooks/useReleaseUpdateNotice';
import { formatAppVersion } from '../../lib/appVersion';
import { translate } from '../../lib/i18n';
import { Badge } from '../common/Badge';
import { ExternalLink, RefreshCw, Sparkles, X } from '../icons/IconfontIcons';

export function AppVersionCard({
  update,
  notice = false,
  embedded = false,
}: {
  update: ReleaseUpdateNotice;
  notice?: boolean;
  embedded?: boolean;
}) {
  const {
    currentVersion,
    currentBuild,
    phase,
    latestVersion,
    latestBuild,
    notesPreview,
    hasUpdate,
    dismissed,
  } = update;

  const currentLabel = formatAppVersion(currentVersion, currentBuild);
  const nextBadge = latestVersion ? formatAppVersion(latestVersion, latestBuild) : '';
  const nextPlain = latestVersion ? formatAppVersion(latestVersion, latestBuild, { prefixV: false }) : '';

  if (notice) {
    if (!hasUpdate || dismissed || !nextBadge) return null;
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
              <Badge tone="accent" size="sm" pill className="tabular-nums">
                {nextBadge}
              </Badge>
            </div>
            <p className="mt-1 line-clamp-2 text-[12px] leading-relaxed text-[var(--plip-ink-soft)]">
              {notesPreview || translate('发现新版本 {version}', { version: nextPlain })}
            </p>
          </div>
          <button
            type="button"
            onClick={update.dismiss}
            aria-label={translate('关闭')}
            className="plip-close-button -mr-1 -mt-1 grid shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
          >
            <X aria-hidden="true" />
          </button>
        </div>
        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={update.dismiss}
            data-variant="ghost"
            data-size="sm"
            className="plip-btn plip-nav-hit relative"
          >
            {translate('稍后')}
          </button>
          <button
            type="button"
            onClick={() => void update.openDownload()}
            data-variant="primary"
            data-size="sm"
            className="plip-btn plip-press-control plip-nav-hit relative gap-1.5"
          >
            <span>{translate('前往下载')}</span>
            <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
          </button>
        </div>
      </section>
    );
  }

  if (!currentLabel) return null;

  const status = {
    idle: '',
    checking: translate('正在检查更新…'),
    current: translate('已是最新版本。'),
    available: nextPlain ? translate('发现新版本 {version}', { version: nextPlain }) : translate('发现新版本'),
    failed: translate('暂时无法获取更新信息。'),
  }[phase];

  return (
    <section
      className={embedded ? 'grid grid-cols-1 min-w-0 content-start gap-1 py-2.5' : 'plip-settings-card grid grid-cols-1 min-w-0 content-start gap-1 py-3'}
      aria-labelledby="profile-app-version-title"
    >
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h2 id="profile-app-version-title" className="plip-settings-module-title plip-settings-row-label">
          <RefreshCw className="plip-settings-row-icon" aria-hidden="true" />
          {translate('软件更新')}
          <span className="text-xs font-normal tabular-nums text-[var(--plip-ink-soft)]">
            {currentLabel}
          </span>
          {hasUpdate && nextBadge && (
            <Badge tone="accent" size="sm" pill className="tabular-nums">
              {nextBadge}
            </Badge>
          )}
        </h2>
        <div className="flex shrink-0 items-center gap-2">
          {hasUpdate ? (
            <button
              type="button"
              onClick={() => void update.openDownload()}
              data-variant="soft"
              data-size="sm"
              className="plip-btn plip-press-control plip-nav-hit relative gap-1"
            >
              <span>{translate('前往下载')}</span>
              <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
            </button>
          ) : (
            <button
              type="button"
              disabled={phase === 'checking'}
              onClick={() => void update.checkNow()}
              data-variant="soft"
              data-size="sm"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              {translate('检查更新')}
            </button>
          )}
        </div>
      </div>
      {(status || (hasUpdate && notesPreview)) && (
        <div className="grid grid-cols-1 gap-1.5 pl-[calc(var(--plip-settings-icon-size)+var(--plip-settings-column-gap))]">
          <p role="status" aria-live="polite" className="empty:hidden text-xs leading-relaxed text-[var(--plip-ink-soft)]">
            {status}
          </p>
          {hasUpdate && notesPreview && (
            <p className="text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
              {notesPreview}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
