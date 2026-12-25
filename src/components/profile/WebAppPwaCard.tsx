import type { PwaController } from '../../hooks/usePwa';
import { translate } from '../../lib/i18n';
import { Download, RefreshCw } from '../icons/IconfontIcons';

interface WebAppPwaCardProps {
  pwa: PwaController;
  notice?: 'update' | 'install';
  onToast?: (message: string) => void;
}

const FLOATING_NOTICE_CLASS =
  'fixed inset-x-4 bottom-[calc(var(--plip-safe-bottom)+5rem)] z-[85] flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--plip-border)] bg-[var(--plip-surface)] p-4 shadow-lg sm:inset-x-auto sm:bottom-5 sm:right-5 sm:max-w-sm';

export function WebAppPwaCard({ pwa, notice, onToast }: WebAppPwaCardProps) {
  if (!pwa.supported) return null;

  const isInstalled = pwa.isStandalone || pwa.installed;

  const handleInstall = () => {
    void pwa.promptInstall().then((outcome) => {
      if (outcome === 'accepted') {
        onToast?.(translate('Plip 已安装为应用'));
      }
    });
  };

  if (notice === 'update') {
    if (!pwa.updateAvailable || pwa.updateDismissed) return null;
    const applying = pwa.updateStatus === 'applying';
    return (
      <section
        aria-label={translate('发现新版本')}
        className={FLOATING_NOTICE_CLASS}
      >
        <div className="min-w-0">
          <p className="text-sm font-semibold">{translate('发现新版本')}</p>
          <p role="status" aria-live="polite" className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
            {applying ? translate('正在应用更新…') : translate('网页应用更新已准备就绪，刷新后生效。')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {!applying && (
            <button
              type="button"
              onClick={pwa.dismissUpdateNotice}
              className="cursor-pointer text-xs text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
            >
              {translate('稍后')}
            </button>
          )}
          <button
            type="button"
            disabled={applying}
            onClick={() => void pwa.applyUpdate()}
            className="plip-press-control min-h-7 rounded-md bg-[var(--plip-accent-soft)] px-2.5 text-xs font-medium text-[var(--plip-accent)] enabled:cursor-pointer disabled:opacity-50 pointer-coarse:min-h-9"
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
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={pwa.dismissInstallBanner}
            className="cursor-pointer text-xs text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)]"
          >
            {translate('暂不')}
          </button>
          <button
            type="button"
            disabled={pwa.installing}
            onClick={handleInstall}
            className="plip-press-control min-h-7 rounded-md bg-[var(--plip-accent-soft)] px-2.5 text-xs font-medium text-[var(--plip-accent)] enabled:cursor-pointer disabled:opacity-50 pointer-coarse:min-h-9"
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

  const description = pwa.isStandalone
    ? translate('已作为独立应用运行，支持离线打开书架与本地书籍。')
    : pwa.installed
      ? translate('Plip 已安装为应用')
      : pwa.canInstall
        ? translate('安装到桌面或主屏幕，以独立窗口打开并支持离线阅读。')
        : pwa.iosInstallGuide
          ? translate('在 Safari 中轻点「分享」按钮，选择「添加到主屏幕」，即可作为独立应用使用。')
          : translate('可通过浏览器地址栏或菜单将 Plip 安装为应用，支持独立窗口与离线阅读。');

  const connectivityNote = !pwa.isOnline
    ? translate('当前处于离线模式，本地书籍与笔记仍可正常阅读。')
    : pwa.offlineReady
      ? translate('离线缓存已就绪。')
      : '';

  return (
    <section className="plip-settings-card grid min-w-0 content-start gap-2 py-3" aria-labelledby="profile-pwa-title">
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2">
        <h2 id="profile-pwa-title" className="plip-settings-module-title plip-settings-row-label">
          {pwa.updateAvailable
            ? <RefreshCw className="plip-settings-row-icon" aria-hidden="true" />
            : <Download className="plip-settings-row-icon" aria-hidden="true" />}
          {translate('网页应用（PWA）')}
          {isInstalled && (
            <span className="rounded-md bg-[var(--plip-accent-soft)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--plip-accent)]">
              {translate('已安装')}
            </span>
          )}
          {!pwa.isOnline && (
            <span className="rounded-md bg-[var(--plip-surface-muted)] px-1.5 py-0.5 text-[11px] font-medium text-[var(--plip-ink-soft)]">
              {translate('离线')}
            </span>
          )}
        </h2>
        <div className="flex shrink-0 items-center gap-2">
          {pwa.swRegistered && !pwa.updateAvailable && pwa.canInstall && !isInstalled && (
            <button
              type="button"
              disabled={checking}
              onClick={() => void pwa.checkForUpdate()}
              className="cursor-pointer text-xs text-[var(--plip-ink-soft)] hover:text-[var(--plip-ink)] disabled:opacity-50"
            >
              {translate('检查更新')}
            </button>
          )}
          {pwa.updateAvailable ? (
            <button
              type="button"
              disabled={applying}
              onClick={() => void pwa.applyUpdate()}
              className="plip-press-control min-h-7 rounded-md bg-[var(--plip-accent-soft)] px-2.5 text-xs font-medium text-[var(--plip-accent)] enabled:cursor-pointer disabled:opacity-50 pointer-coarse:min-h-9"
            >
              {applying ? translate('正在应用更新…') : translate('刷新更新')}
            </button>
          ) : pwa.canInstall && !isInstalled ? (
            <button
              type="button"
              disabled={pwa.installing}
              onClick={handleInstall}
              className="plip-press-control min-h-7 rounded-md bg-[var(--plip-accent-soft)] px-2.5 text-xs font-medium text-[var(--plip-accent)] enabled:cursor-pointer disabled:opacity-50 pointer-coarse:min-h-9"
            >
              {pwa.installing ? translate('正在安装…') : translate('安装应用')}
            </button>
          ) : pwa.swRegistered ? (
            <button
              type="button"
              disabled={checking}
              onClick={() => void pwa.checkForUpdate()}
              className="plip-press-control min-h-7 rounded-md bg-[var(--plip-accent-soft)] px-2.5 text-xs font-medium text-[var(--plip-accent)] enabled:cursor-pointer disabled:opacity-50 pointer-coarse:min-h-9"
            >
              {translate('检查更新')}
            </button>
          ) : null}
        </div>
      </div>
      <div className="space-y-1 text-xs leading-relaxed text-[var(--plip-ink-soft)]">
        <p>{description}</p>
        {connectivityNote && <p>{connectivityNote}</p>}
        <p role="status" aria-live="polite" className="empty:hidden">
          {updateLine}
        </p>
      </div>
    </section>
  );
}
