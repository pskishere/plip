import { useEffect, useState } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import type { LocalMtProgress, LocalMtStatus } from '../../types/book';

export interface OfflineResourceItem {
  id: string;
  name: string;
  detail?: string;
  busy?: boolean;
  disabled?: boolean;
  progress?: LocalMtProgress | null;
  remove: () => Promise<void>;
}

interface OfflineResourceListProps {
  heading: string;
  items: readonly OfflineResourceItem[];
  className?: string;
  hideHeading?: boolean;
}

export function OfflineResourceList({ heading, items, className = '', hideHeading = false }: OfflineResourceListProps) {
  const [selected, setSelected] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [notice, setNotice] = useState<'removed' | 'failed' | null>(null);

  useEffect(() => {
    if (selected && !items.some((item) => item.id === selected && !item.busy && !item.disabled)) {
      setSelected(null);
    }
  }, [items, selected]);

  if (items.length === 0 && !notice) return null;

  const remove = async (item: OfflineResourceItem) => {
    setNotice(null);
    setRemoving(true);
    try {
      await item.remove();
      setNotice('removed');
      setSelected(null);
    } catch {
      setNotice('failed');
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className={`${hideHeading ? 'space-y-2' : 'space-y-2 pt-2'} ${className}`.trim()}>
      {!hideHeading && <div className="plip-set-subhead">{heading}</div>}
      {items.length > 0 && (
        <ul className="plip-set-list">
          {items.map((item) => {
            const confirm = selected === item.id && !item.busy && !item.disabled;
            const percent = item.progress && Math.round(Math.max(0, Math.min(1, item.progress.progress)) * 100);
            return (
              <li key={item.id}>
                <div className="plip-set-row" data-nowrap="true">
                  <div className="min-w-0 flex-1">
                    <p className="break-words text-[12.5px] font-medium text-[var(--plip-ink)]">{item.name}</p>
                    {item.detail && (
                      <p className="text-[11.5px] text-[var(--plip-ink-muted)]">{item.detail}</p>
                    )}
                  </div>
                  {item.busy ? (
                    <span className="ml-auto shrink-0 text-xs tabular-nums text-[var(--plip-accent)]">
                      {percent ? `${percent}%` : translate('正在下载…')}
                    </span>
                  ) : (
                    <div className="ml-auto flex shrink-0 items-center gap-2">
                      {confirm && (
                        <>
                          <button
                            type="button"
                            disabled={removing || item.disabled}
                            onClick={() => {
                              setSelected(null);
                              setNotice(null);
                            }}
                            className="plip-inline-act plip-nav-hit relative text-[12px] disabled:opacity-50"
                            data-tone="muted"
                          >
                            {translate('取消')}
                          </button>
                          <span className="plip-slash" aria-hidden="true">/</span>
                        </>
                      )}
                      <button
                        type="button"
                        disabled={removing || item.disabled}
                        aria-label={translate(confirm ? '确认删除 {name}' : '删除 {name}', { name: item.name })}
                        onClick={() => {
                          if (confirm) void remove(item);
                          else {
                            setSelected(item.id);
                            setNotice(null);
                          }
                        }}
                        className="plip-inline-act plip-nav-hit relative text-[12px] disabled:opacity-50"
                        data-tone={confirm ? 'danger' : 'muted'}
                      >
                        {translate(confirm ? (removing ? '正在删除…' : '确认删除') : '删除')}
                      </button>
                    </div>
                  )}
                </div>
                {confirm && (
                  <p className="mt-1 text-[11px] text-[var(--plip-ink-soft)]">
                    {translate('删除后，下次使用需要重新下载。')}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {notice === 'failed' && (
        <p role="alert" className="text-xs text-[var(--plip-danger)]">
          {translate('删除失败，请稍后重试。')}
        </p>
      )}
      {notice === 'removed' && (
        <p role="status" className="text-xs text-[var(--plip-ink-soft)]">
          {translate('已删除所选内容')}
        </p>
      )}
    </div>
  );
}

interface LanguagePack {
  from: string;
  to: string;
}

interface TranslationOfflineResourcesProps {
  translation: LocalMtStatus | null;
  translationProgress: LocalMtProgress | null;
  showingInstallCard?: boolean;
  onRemoveTranslation: () => Promise<void>;
}

export function TranslationOfflineResources({
  translation,
  translationProgress,
  showingInstallCard = false,
  onRemoveTranslation,
}: TranslationOfflineResourcesProps) {
  const locale = useLocale();
  const [packs, setPacks] = useState<LanguagePack[]>([]);

  useEffect(() => {
    let active = true;
    let refreshVersion = 0;
    let unlisten: (() => void) | undefined;
    void import('../../lib/translation/localTranslator')
      .then(({ listLocalTranslationPacks, LOCAL_TRANSLATION_PACKS_CHANGED }) => {
        if (!active) return;
        const update = () => {
          const version = ++refreshVersion;
          void listLocalTranslationPacks()
            .then((next) => {
              if (active && version === refreshVersion) setPacks(next);
            })
            .catch(() => {});
        };
        window.addEventListener(LOCAL_TRANSLATION_PACKS_CHANGED, update);
        unlisten = () => window.removeEventListener(LOCAL_TRANSLATION_PACKS_CHANGED, update);
        update();
      })
      .catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const items: OfflineResourceItem[] = [];
  const showHunyuan = Boolean(
    translation && (
      (translation.removable ?? translation.modelReady)
      || (translation.installing && !showingInstallCard)
    ),
  );
  if (translation && showHunyuan) {
    items.push({
      id: 'hunyuan',
      name: translate('离线高精度翻译'),
      busy: translation.installing,
      progress: translationProgress,
      remove: onRemoveTranslation,
    });
  }

  if (packs.length > 0) {
    const languages = new Intl.DisplayNames([locale], { type: 'language' });
    for (const { from, to } of packs) {
      items.push({
        id: `${from}-${to}`,
        name: `${languages.of(from.replace('_', '-'))} → ${languages.of(to.replace('_', '-'))}`,
        detail: translate('本地离线'),
        remove: async () => {
          const { removeLocalTranslationPack } = await import('../../lib/translation/localTranslator');
          await removeLocalTranslationPack(from, to);
          setPacks((current) => current.filter((pack) => pack.from !== from || pack.to !== to));
        },
      });
    }
  }

  return <OfflineResourceList heading={translate('已下载')} items={items} className="mt-2" />;
}
