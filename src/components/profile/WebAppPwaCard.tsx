import type { PwaController } from '../../hooks/usePwa';
import { formatAppVersion, getBundledAppVersion } from '../../lib/appVersion';
import { translate } from '../../lib/i18n';
import { Badge } from '../common/Badge';
import { Download, RefreshCw, Sparkles, X } from '../icons/IconfontIcons';

interface WebAppPwaCardProps {
  pwa: PwaController;
  notice?: 'update' | 'install';
  embedded?: boolean;
}

const FLOATING_NOTICE_CLASS =
  'plip-motion-popover fixed inset-x-3.5 bottom-[calc(var(--plip-bottom-chrome-height,0px)+14px)] z-[var(--plip-z-toast)] flex flex-col gap-3 rounded-2xl bg-[var(--plip-surface)] p-4 shadow-[var(--plip-popover-shadow)] sm:inset-x-auto sm:bottom-5 sm:right-5 sm:w-[360px]';

export function WebAppPwaCard({ pwa, notice, embedded = false }: WebAppPwaCardProps) {
  if (!pwa.supported) return null;

  const isInstalled = pwa.isStandalone || pwa.installed;

  const handleInstall = () => {
    void pwa.promptInstall();
  };

  if (notice === 'update') {
    if (!pwa.updateAvailable || pwa.updateDismissed) return null;
    const applying = pwa.updateStatus === 'applying';
    return (
      <section
        aria-label={translate('发现新版本')}
        className={FLOATING_NOTICE_CLASS}
      >
        <div className="flex items-start gap-2.5">
          <span
            aria-hidden="true"
            className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-xl bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]"
          >
            <Sparkles className="size-4" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-[13.5px] font-semibold text-[var(--plip-ink)]">{translate('发现新版本')}</p>
            <p role="status" aria-live="polite" className="mt-0.5 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
              {applying ? translate('正在应用更新…') : translate('网页应用更新已准备就绪，刷新后生效。')}
            </p>
          </div>
          {!applying && (
            <button
              type="button"
              onClick={pwa.dismissUpdateNotice}
              aria-label={translate('关闭')}
              className="plip-close-button -mr-1 -mt-1 grid shrink-0 cursor-pointer place-items-center rounded-full text-[var(--plip-ink-muted)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
            >
              <X aria-hidden="true" />
            </button>
          )}
        </div>
        <div className="flex items-center justify-end gap-2">
          {!applying && (
            <button
              type="button"
              onClick={pwa.dismissUpdateNotice}
              data-variant="ghost"
              data-size="sm"
              className="plip-btn plip-nav-hit relative"
            >
              {translate('稍后')}
            </button>
          )}
          <button
            type="button"
            disabled={applying}
            onClick={() => void pwa.applyUpdate()}
            data-variant="primary"
            data-size="sm"
            className="plip-btn plip-press-control plip-nav-hit relative"
          >
            {applying ? translate('正在应用更新…') : translate('刷新更新')}
          </button>
        </div>
      </section>
    );
  }

  if (notice === 'install') {
    if (!pwa.canInstall || isInstalled || pwa.installDismissed || pwa.updateAvailable) return null;
    return (
      <section
        aria-label={translate('安装 Plip 网页应用')}
        className={FLOATING_NOTICE_CLASS}
      >
        <div className="min-w-0">
          <p className="text-sm font-semibold">{translate('安装 Plip 网页应用')}</p>
          <p className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
            {translate('独立窗口打开，支持离线阅读与本地文件关联。')}
          </p>
        </div>
        <div className="flex shrink-0 items-center justify-end gap-2">
          <button
            type="button"
            onClick={pwa.dismissInstallBanner}
            data-variant="ghost"
            data-size="sm"
            className="plip-btn plip-nav-hit relative"
          >
            {translate('暂不')}
          </button>
          <button
            type="button"
            disabled={pwa.installing}
            onClick={handleInstall}
            data-variant="primary"
            data-size="sm"
            className="plip-btn plip-press-control plip-nav-hit relative"
          >
            {pwa.installing ? translate('正在安装…') : translate('安装')}
          </button>
        </div>
      </section>
    );
  }

  const checking = pwa.updateStatus === 'checking';
  const applying = pwa.updateStatus === 'applying';
  const updateLine = {
    idle: '',
    checking: translate('正在检查更新…'),
    current: translate('已是最新版本。'),
    available: translate('网页应用更新已准备就绪，刷新后生效。'),
    applying: translate('正在应用更新…'),
    failed: translate('暂时无法获取更新信息。'),
  }[pwa.updateStatus];

  const connectivityNote = !pwa.isOnline
    ? translate('当前离线，本地书库可正常阅读。')
    : '';

  const bundledVersion = getBundledAppVersion();
  const versionLabel = formatAppVersion(bundledVersion.version, bundledVersion.build);

  return (
    <section
      className={embedded ? 'grid grid-cols-1 min-w-0 content-start gap-1 py-2.5' : 'plip-settings-card grid grid-cols-1 min-w-0 content-start gap-1 py-3'}
      aria-labelledby="profile-pwa-title"
    >
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h2 id="profile-pwa-title" className="plip-settings-module-title plip-settings-row-label">
          {pwa.updateAvailable
            ? <RefreshCw className="plip-settings-row-icon" aria-hidden="true" />
            : <Download className="plip-settings-row-icon" aria-hidden="true" />}
          {translate('网页应用')}
          {versionLabel && (
            <span className="text-xs font-normal tabular-nums text-[var(--plip-ink-soft)]">
              {versionLabel}
            </span>
          )}
          {isInstalled && (
            <Badge tone="accent">
              {translate('已安装')}
            </Badge>
          )}
          {!pwa.isOnline && (
            <Badge tone="neutral">
              {translate('离线')}
            </Badge>
          )}
        </h2>
        <div className="flex shrink-0 items-center gap-2">
          {pwa.swRegistered && !pwa.updateAvailable && pwa.canInstall && !isInstalled && (
            <button
              type="button"
              disabled={checking}
              onClick={() => void pwa.checkForUpdate()}
              data-variant="ghost"
              data-size="sm"
              className="plip-btn plip-nav-hit relative"
            >
              {translate('检查更新')}
            </button>
          )}
          {pwa.updateAvailable ? (
            <button
              type="button"
              disabled={applying}
              onClick={() => void pwa.applyUpdate()}
              data-variant="soft"
              data-size="sm"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              {applying ? translate('正在应用更新…') : translate('刷新更新')}
            </button>
          ) : pwa.canInstall && !isInstalled ? (
            <button
              type="button"
              disabled={pwa.installing}
              onClick={handleInstall}
              data-variant="soft"
              data-size="sm"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              {pwa.installing ? translate('正在安装…') : translate('安装应用')}
            </button>
          ) : pwa.swRegistered ? (
            <button
              type="button"
              disabled={checking}
              onClick={() => void pwa.checkForUpdate()}
              data-variant="soft"
              data-size="sm"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              {translate('检查更新')}
            </button>
          ) : null}
        </div>
      </div>
      {(connectivityNote || updateLine) && (
        <div className="space-y-1 pl-[calc(var(--plip-settings-icon-size)+var(--plip-settings-column-gap))] text-xs leading-relaxed text-[var(--plip-ink-soft)]">
          {connectivityNote && <p>{connectivityNote}</p>}
          <p role="status" aria-live="polite" className="empty:hidden">
            {updateLine}
          </p>
        </div>
      )}
    </section>
  );
}
