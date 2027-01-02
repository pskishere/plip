import React, { useEffect, useId, useMemo, useState } from 'react';
import {
  Badge,
  Button,
  Check,
  Clock,
  MessageSquare,
  useLocale,
  X,
} from '../../../core/plugins/hostSdk';
import type { AskUserRequest } from '../harness/askUser';

interface LocalizedTextMap {
  'zh-CN': string;
  'zh-TW': string;
  en: string;
  ja: string;
}

function pickText(locale: string, map: LocalizedTextMap): string {
  if (locale === 'zh-CN') return map['zh-CN'];
  if (locale === 'zh-TW') return map['zh-TW'];
  if (locale === 'ja') return map.ja;
  if (locale === 'en') return map.en;
  if (locale.startsWith('zh-Hant') || locale.startsWith('zh-TW') || locale.startsWith('zh-HK')) {
    return map['zh-TW'];
  }
  if (locale.startsWith('zh')) return map['zh-CN'];
  if (locale.startsWith('ja')) return map.ja;
  return map.en;
}

function formatCountdownSeconds(remainingSec: number, locale: string): string {
  const safe = Math.max(0, Math.floor(remainingSec));
  if (safe === 0) {
    return pickText(locale, {
      'zh-CN': '已过期',
      'zh-TW': '已過期',
      en: 'Expired',
      ja: '期限切れ',
    });
  }
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  const clock = mins > 0 ? `${mins}:${String(secs).padStart(2, '0')}` : `${secs}s`;
  return pickText(locale, {
    'zh-CN': `剩余 ${clock}`,
    'zh-TW': `剩餘 ${clock}`,
    en: `${clock} left`,
    ja: `残り ${clock}`,
  });
}

export interface AgentAskUserSubmitPayload {
  selectedOptionIds: string[];
  selectedLabels: string[];
  customText?: string;
}

export interface AgentAskUserCardProps {
  request: AskUserRequest;
  queuedCount?: number;
  onSubmit: (payload: AgentAskUserSubmitPayload) => void;
  onCancel: () => void;
}

export const AgentAskUserCard = React.memo(function AgentAskUserCard({
  request,
  queuedCount = 1,
  onSubmit,
  onCancel,
}: AgentAskUserCardProps) {
  const locale = useLocale();
  const customInputId = useId();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [customText, setCustomText] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    setSelectedIds([]);
    setCustomText('');
    setNowMs(Date.now());
  }, [request.requestId]);

  useEffect(() => {
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [request.requestId, request.expiresAt]);

  const remainingSec = Math.max(0, Math.ceil((request.expiresAt - nowMs) / 1000));
  const expired = remainingSec <= 0;
  const urgent = remainingSec > 0 && remainingSec <= 15;

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const trimmedCustom = request.allowCustomInput ? customText.trim() : '';
  const canSubmit = !expired && (selectedIds.length > 0 || trimmedCustom.length > 0);

  const toggleOption = (optionId: string) => {
    if (expired) return;
    setSelectedIds((prev) => {
      if (request.multiSelect) {
        return prev.includes(optionId)
          ? prev.filter((id) => id !== optionId)
          : [...prev, optionId];
      }
      if (prev.length === 1 && prev[0] === optionId) {
        return request.allowCustomInput ? [] : prev;
      }
      return [optionId];
    });
  };

  const handleSubmit = () => {
    if (!canSubmit) return;
    const orderedIds = request.options
      .filter((opt) => selectedSet.has(opt.id))
      .map((opt) => opt.id);
    const orderedLabels = request.options
      .filter((opt) => selectedSet.has(opt.id))
      .map((opt) => opt.label);
    onSubmit({
      selectedOptionIds: orderedIds,
      selectedLabels: orderedLabels,
      ...(trimmedCustom ? { customText: trimmedCustom } : {}),
    });
  };

  const headingLabel = pickText(locale, {
    'zh-CN': '需要你补充确认',
    'zh-TW': '需要你補充確認',
    en: 'Clarification Needed',
    ja: '確認のお願い',
  });

  const modeLabel = request.multiSelect
    ? pickText(locale, {
        'zh-CN': '可多选',
        'zh-TW': '可多選',
        en: 'Multi-select',
        ja: '複数選択可',
      })
    : pickText(locale, {
        'zh-CN': '单选',
        'zh-TW': '單選',
        en: 'Single choice',
        ja: '単一選択',
      });

  const customInputLabel = pickText(locale, {
    'zh-CN': '或补充说明',
    'zh-TW': '或補充說明',
    en: 'Or add a custom reply',
    ja: 'または自由入力',
  });

  const customInputPlaceholder = pickText(locale, {
    'zh-CN': '输入你的偏好或补充说明…',
    'zh-TW': '輸入你的偏好或補充說明…',
    en: 'Type your preference or additional details…',
    ja: '希望や補足を入力…',
  });

  const cancelLabel = pickText(locale, {
    'zh-CN': '跳过',
    'zh-TW': '略過',
    en: 'Skip',
    ja: 'スキップ',
  });

  const submitLabel = pickText(locale, {
    'zh-CN': '提交回复',
    'zh-TW': '送出回覆',
    en: 'Submit',
    ja: '送信',
  });

  return (
    <section
      role="region"
      aria-label={headingLabel}
      className="plip-eink-card rounded-2xl bg-[var(--plip-info-soft)] p-3 text-[12.5px] text-[var(--plip-ink)] shadow-[var(--plip-elev-card)]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-1.5">
          <Badge tone="info" size="sm">
            <MessageSquare className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span>{headingLabel}</span>
          </Badge>
          <Badge tone="neutral" size="sm">
            {modeLabel}
          </Badge>
          {queuedCount > 1 && (
            <Badge tone="neutral" size="sm" className="tabular-nums">
              1/{queuedCount}
            </Badge>
          )}
        </div>

        <span
          role="status"
          aria-live="polite"
          className={`inline-flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums ${
            expired || urgent
              ? 'font-medium text-[var(--plip-danger)]'
              : 'text-[var(--plip-ink-muted)]'
          }`}
        >
          <Clock className="h-3 w-3 shrink-0" aria-hidden="true" />
          <span>{formatCountdownSeconds(remainingSec, locale)}</span>
        </span>
      </div>

      <p className="mt-2 text-[13px] font-semibold leading-snug text-[var(--plip-ink)]">
        {request.question}
      </p>

      {request.context && (
        <p className="mt-1 text-[12px] leading-relaxed text-[var(--plip-ink-soft)]">
          {request.context}
        </p>
      )}

      {request.options.length > 0 && (
        <div
          role={request.multiSelect ? 'group' : 'radiogroup'}
          aria-label={request.question}
          className="mt-2.5 space-y-1.5"
        >
          {request.options.map((option) => {
            const selected = selectedSet.has(option.id);
            return (
              <button
                key={option.id}
                type="button"
                role={request.multiSelect ? 'checkbox' : 'radio'}
                aria-checked={selected}
                disabled={expired}
                onClick={() => toggleOption(option.id)}
                className={`plip-press-control flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition cursor-pointer disabled:cursor-not-allowed disabled:opacity-50 ${
                  selected
                    ? 'bg-[var(--plip-accent-soft-solid)] ring-1 ring-[var(--plip-accent)]'
                    : 'bg-[var(--plip-card-bg)] hover:bg-[var(--plip-surface-muted)]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className={`mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center transition ${
                    request.multiSelect ? 'rounded-md' : 'rounded-full'
                  } ${
                    selected
                      ? 'bg-[var(--plip-accent)] text-[var(--plip-on-accent)]'
                      : 'border border-[var(--plip-border-strong)] bg-[var(--plip-surface)]'
                  }`}
                >
                  {selected &&
                    (request.multiSelect ? (
                      <Check className="h-3 w-3" />
                    ) : (
                      <span className="h-1.5 w-1.5 rounded-full bg-[var(--plip-on-accent)]" />
                    ))}
                </span>

                <span className="min-w-0 flex-1">
                  <span className="block text-[12.5px] font-medium leading-snug text-[var(--plip-ink)]">
                    {option.label}
                  </span>
                  {option.description && (
                    <span className="mt-0.5 block text-[11.5px] leading-snug text-[var(--plip-ink-muted)]">
                      {option.description}
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {request.allowCustomInput && (
        <div className="mt-2.5">
          <label
            htmlFor={customInputId}
            className="mb-1 block text-[11.5px] font-medium text-[var(--plip-ink-soft)]"
          >
            {customInputLabel}
          </label>
          <input
            id={customInputId}
            type="text"
            value={customText}
            disabled={expired}
            maxLength={1000}
            placeholder={customInputPlaceholder}
            onChange={(event) => setCustomText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && canSubmit) {
                event.preventDefault();
                handleSubmit();
              }
            }}
            className="w-full rounded-xl bg-[var(--plip-card-bg)] px-2.5 py-1.5 text-[12.5px] text-[var(--plip-ink)] ring-1 ring-[var(--plip-border)] outline-none placeholder:text-[var(--plip-ink-muted)] focus:ring-2 focus:ring-[var(--plip-accent)] disabled:cursor-not-allowed disabled:opacity-50"
          />
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center justify-end gap-2">
        <Button variant="secondary" size="sm" onClick={onCancel}>
          <X className="size-3.5" aria-hidden="true" />
          <span>{cancelLabel}</span>
        </Button>
        <Button variant="primary" size="sm" disabled={!canSubmit} onClick={handleSubmit}>
          <Check className="size-3.5" aria-hidden="true" />
          <span>{submitLabel}</span>
        </Button>
      </div>
    </section>
  );
});
