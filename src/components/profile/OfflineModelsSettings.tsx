import { useEffect, useState } from 'react';
import { translate, useLocale } from '../../lib/i18n';
import type { LocalMtProgress, LocalMtStatus, LocalTtsStatus } from '../../types/book';
import { Database } from '../icons/IconfontIcons';
import { SettingsModule } from './SettingsModule';

interface LanguagePack {
  from: string;
  to: string;
}

interface DownloadedModel {
  id: string;
  name: string;
  kind: string;
  busy?: boolean;
  progress?: LocalMtProgress | null;
  remove: () => Promise<void>;
}

interface OfflineModelsSettingsProps {
  speech: LocalTtsStatus;
  speechProgress: LocalMtProgress | null;
  translation: LocalMtStatus | null;
  translationProgress: LocalMtProgress | null;
  onRemoveSpeech: () => Promise<void>;
  onRemoveTranslation: () => Promise<void>;
}

export function OfflineModelsSettings({ speech, speechProgress, translation, translationProgress,
  onRemoveSpeech, onRemoveTranslation }: OfflineModelsSettingsProps) {
  const locale = useLocale();
  const [packs, setPacks] = useState<LanguagePack[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const [notice, setNotice] = useState<'removed' | 'failed' | null>(null);

  useEffect(() => {
    let active = true;
    let refreshVersion = 0;
    let unlisten: (() => void) | undefined;
    void import('../../lib/translation/localTranslator').then(({ listLocalTranslationPacks, LOCAL_TRANSLATION_PACKS_CHANGED }) => {
      if (!active) return;
      const update = () => {
        const version = ++refreshVersion;
        void listLocalTranslationPacks().then((next) => {
          if (active && version === refreshVersion) setPacks(next);
        }).catch(() => {});
      };
      window.addEventListener(LOCAL_TRANSLATION_PACKS_CHANGED, update);
      unlisten = () => window.removeEventListener(LOCAL_TRANSLATION_PACKS_CHANGED, update);
      update();
    }).catch(() => {});
    return () => {
      active = false;
      unlisten?.();
    };
  }, []);

  const models: DownloadedModel[] = [];
  if (speech.installing || (speech.removable ?? speech.modelReady)) {
    models.push({ id: 'zipvoice', name: 'ZipVoice', kind: translate('本地离线语音'),
      busy: speech.installing, progress: speechProgress, remove: onRemoveSpeech });
  }
  if (translation && (translation.installing || (translation.removable ?? translation.modelReady))) {
    models.push({
      id: 'hunyuan', name: translate('腾讯混元 Hy-MT3-1.8B'), kind: translate('阅读翻译'),
      busy: translation.installing, progress: translationProgress, remove: onRemoveTranslation,
    });
  }

  if (!models.length && !packs.length && !speech.supported && !translation?.supported && !notice) return null;

  const languages = new Intl.DisplayNames([locale], { type: 'language' });
  for (const { from, to } of packs) {
    models.push({
      id: `${from}-${to}`,
      name: `${languages.of(from.replace('_', '-'))} → ${languages.of(to.replace('_', '-'))}`,
      kind: translate('离线翻译语言包'),
      remove: async () => {
        const { removeLocalTranslationPack } = await import('../../lib/translation/localTranslator');
        await removeLocalTranslationPack(from, to);
        setPacks((current) => current.filter((pack) => pack.from !== from || pack.to !== to));
      },
    });
  }

  const remove = async (model: DownloadedModel) => {
    setNotice(null);
    setRemoving(true);
    try {
      await model.remove();
      setNotice('removed');
      setSelected(null);
    } catch {
      setNotice('failed');
    } finally {
      setRemoving(false);
    }
  };

  const button = 'min-h-7 rounded-lg px-2.5 text-xs font-medium enabled:cursor-pointer enabled:hover:bg-[var(--plip-surface)] disabled:opacity-50';
  return (
    <SettingsModule icon={Database} label={translate('离线模型')} titleId="profile-offline-models-title">
      {models.length === 0 && (
        <p className="text-xs text-[var(--plip-ink-soft)]">{translate('暂无已下载的离线模型')}</p>
      )}
      {models.length > 0 && (
        <ul className="space-y-1.5">
          {models.map((model) => {
            const confirm = selected === model.id && !model.busy;
            const percent = model.progress && Math.round(Math.max(0, Math.min(1, model.progress.progress)) * 100);
            return (
              <li key={model.id} className="rounded-lg bg-[var(--plip-surface-muted)]/55 px-2.5 py-1.5">
                <div className="flex min-h-9 flex-wrap items-center justify-between gap-x-2 gap-y-1">
                  <div className="min-w-0">
                    <p className="break-words text-xs font-medium text-[var(--plip-ink)]">{model.name}</p>
                    <p className="text-[11px] text-[var(--plip-ink-soft)]">{model.kind}</p>
                  </div>
                  {model.busy ? (
                    <span className="ml-auto text-xs text-[var(--plip-accent)] tabular-nums">
                      {percent ? `${percent}%` : translate('正在下载…')}
                    </span>
                  ) : <div className="ml-auto flex shrink-0 items-center gap-1">
                    {confirm && (
                      <button type="button" disabled={removing} onClick={() => { setSelected(null); setNotice(null); }}
                        className={`${button} text-[var(--plip-ink-soft)]`}>
                        {translate('取消')}
                      </button>
                    )}
                    <button type="button" disabled={removing}
                      aria-label={translate(confirm ? '确认删除 {name}' : '删除 {name}', { name: model.name })}
                      onClick={() => {
                        if (confirm) void remove(model);
                        else { setSelected(model.id); setNotice(null); }
                      }}
                      className={`${button} ${confirm ? 'text-red-600 dark:text-red-400' : 'text-[var(--plip-ink-soft)]'}`}>
                      {translate(confirm ? removing ? '正在删除…' : '确认删除' : '删除')}
                    </button>
                  </div>}
                </div>
                {model.busy && Boolean(percent) && (
                  <div role="progressbar" aria-label={model.name} aria-valuenow={percent ?? undefined}
                    className="mb-1 mt-0.5 h-1 overflow-hidden rounded-full bg-[var(--plip-surface-muted)]">
                    <div className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] motion-reduce:transition-none"
                      style={{ width: `${percent}%` }} />
                  </div>
                )}
                {confirm && (
                  <p className="mt-1 text-[11px] text-[var(--plip-ink-soft)]">{translate('删除后，下次使用需要重新下载。')}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {notice === 'failed' && <p role="alert" className="text-xs text-red-600 dark:text-red-400">{translate('删除失败，请稍后重试。')}</p>}
      {notice === 'removed' && <p role="status" className="text-xs text-[var(--plip-ink-soft)]">{translate('已删除所选离线模型')}</p>}
    </SettingsModule>
  );
}
