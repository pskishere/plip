import { useState } from 'react';
import { translate } from '../../lib/i18n';
import { getSavedNewsApiKey, saveNewsApiKey } from '../../lib/news/newsClient';
import { ExternalLink, ScrollText } from '../icons/IconfontIcons';
import { SettingsModule } from './SettingsModule';

export function NewsSettingsSection() {
  const [savedKey, setSavedKey] = useState<string>(() => getSavedNewsApiKey());
  const [draft, setDraft] = useState<string>(() => getSavedNewsApiKey());
  const [statusMessage, setStatusMessage] = useState<string>('');

  const handleSave = (event: React.FormEvent) => {
    event.preventDefault();
    const cleaned = draft.trim();
    saveNewsApiKey(cleaned);
    setSavedKey(cleaned);
    setDraft(cleaned);
    setStatusMessage(cleaned ? translate('已保存 NewsAPI 密钥') : translate('已清除 NewsAPI 密钥'));
  };

  const handleClear = () => {
    saveNewsApiKey('');
    setSavedKey('');
    setDraft('');
    setStatusMessage(translate('已清除 NewsAPI 密钥'));
  };

  return (
    <SettingsModule icon={ScrollText} label={translate('NewsAPI 数据源')} titleId="profile-news-api-title">
      <form onSubmit={handleSave} className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <label htmlFor="plip-news-api-key" className="text-xs font-medium text-[var(--plip-ink-soft)]">
            {translate('NewsAPI 密钥')}
          </label>
          <span
            className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium ${
              savedKey
                ? 'bg-emerald-500/12 text-emerald-600 dark:text-emerald-400'
                : 'bg-[var(--plip-surface-muted)] text-[var(--plip-ink-muted)]'
            }`}
          >
            {savedKey ? translate('已配置') : translate('未配置')}
          </span>
        </div>

        <input
          id="plip-news-api-key"
          type="password"
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            if (statusMessage) setStatusMessage('');
          }}
          placeholder={translate('输入你的 NewsAPI API Key')}
          autoComplete="off"
          className="h-9 w-full rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface-muted)] px-3 text-xs text-[var(--plip-ink)] placeholder:text-[var(--plip-ink-muted)] focus:border-[var(--plip-accent)] focus:outline-none"
        />

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="submit"
            className="inline-flex h-6 min-h-0 cursor-pointer items-center rounded-md bg-[var(--plip-accent)] px-2.5 text-[11px] font-medium text-white transition hover:opacity-90"
          >
            {translate('保存')}
          </button>
          {savedKey && (
            <button
              type="button"
              onClick={handleClear}
              className="inline-flex h-6 min-h-0 cursor-pointer items-center rounded-md bg-[var(--plip-surface-muted)] px-2.5 text-[11px] font-medium text-[var(--plip-ink-soft)] transition hover:text-[var(--plip-ink)]"
            >
              {translate('清除')}
            </button>
          )}
          <a
            href="https://newsapi.org/register"
            target="_blank"
            rel="noreferrer"
            className="ms-auto inline-flex items-center gap-1 text-[11.5px] font-medium text-[var(--plip-accent)] hover:underline"
          >
            <span>{translate('获取免费 API Key')}</span>
            <ExternalLink className="size-3" aria-hidden="true" />
          </a>
        </div>

        {statusMessage ? (
          <p className="text-[11.5px] text-emerald-600 dark:text-emerald-400">{statusMessage}</p>
        ) : (
          <p className="text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
            {translate('密钥仅保存在本地设备，用于直接向 newsapi.org 拉取新闻。')}
          </p>
        )}
      </form>
    </SettingsModule>
  );
}
