import { useLocale } from '../../../lib/i18n';
import { localizeLabel, translate } from '../i18n';
import { useEffect, useMemo, useState } from 'react';
import {
  Bot,
  Check,
  ChevronDown,
  CircleAlert,
  LoaderCircle,
  Wrench,
} from '../../../components/icons/IconfontIcons';
import type { AgentToolStep } from '../../../types/book';

interface AgentExecutionTimelineProps {
  messageId: string;
  steps: AgentToolStep[];
  active: boolean;
}

interface GroupedRow {
  step: AgentToolStep;
  count: number;
  totalDurationMs: number;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = (ms / 1000).toFixed(1);
  return translate("{sec}秒", { sec });
}

/**
 * Inspired by UniApp-personal AgentExecutionTimeline.vue:
 * - Groups consecutive identical steps (×N)
 * - Vertical connector line linking circular status markers
 * - Auto-expands while running, collapses cleanly once done
 */
export function AgentExecutionTimeline({
  messageId,
  steps,
  active,
}: AgentExecutionTimelineProps) {
  const [expanded, setExpanded] = useState(active);

  useEffect(() => {
    if (active) setExpanded(true);
  }, [messageId, active]);

  const locale = useLocale();
  const view = useMemo(() => {
    const grouped: GroupedRow[] = [];
    for (const step of steps) {
      const last = grouped[grouped.length - 1];
      if (
        last &&
        last.step.toolLabel === step.toolLabel &&
        last.step.status === step.status &&
        (last.step.resultSummary ?? '') === (step.resultSummary ?? '')
      ) {
        last.count += 1;
        last.totalDurationMs += step.durationMs ?? 0;
      } else {
        grouped.push({
          step,
          count: 1,
          totalDurationMs: step.durationMs ?? 0,
        });
      }
    }

    const completed = grouped.filter((g) => g.step.status === 'done').length;
    const failed = grouped.filter((g) => g.step.status === 'error').length;
    const running = grouped.find((g) => g.step.status === 'running');
    const totalMs = steps.reduce((s, st) => s + (st.durationMs ?? 0), 0);

    const status: 'running' | 'done' | 'error' = running
      ? 'running'
      : failed > 0
      ? 'error'
      : 'done';

    const label = running
      ? translate("进行中 · {toolLabel}", { toolLabel: localizeLabel(running.step.toolLabel) })
      : failed > 0
      ? translate("本轮已结束 · {completed} 步完成，{failed} 步未完成", { completed, failed })
      : translate("已完成 {completed} 个步骤", { completed });

    return { rows: grouped, status, label, duration: formatDuration(totalMs) };
  }, [locale, steps]);

  if (steps.length === 0) return null;

  return (
    <section
      aria-label={translate("执行过程")}
      className="mb-2 rounded-lg bg-[var(--plip-surface-muted)]/80 text-[12px] text-[var(--plip-ink-muted)]"
    >
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full min-h-[34px] items-center gap-2 rounded-lg px-2.5 py-1.5 text-left transition hover:bg-[var(--plip-accent-soft)]/50 cursor-pointer"
      >
        <span
          className={`flex shrink-0 items-center gap-1.5 font-medium ${
            view.status === 'error' ? 'text-[var(--plip-danger)]' : 'text-[var(--plip-accent)]'
          }`}
        >
          {view.status === 'running' ? (
            <LoaderCircle className="h-3.5 w-3.5 animate-spin" />
          ) : view.status === 'error' ? (
            <CircleAlert className="h-3.5 w-3.5" />
          ) : (
            <Check className="h-3.5 w-3.5" />
          )}
          <span>{translate("执行过程")}</span>
        </span>

        <span
          role="status"
          title={view.label}
          className="min-w-0 flex-1 truncate text-[11px] text-[var(--plip-ink-soft)]"
        >
          {view.label}
        </span>

        {view.duration && (
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
            {view.duration}
          </span>
        )}

        <ChevronDown
          className={`h-3.5 w-3.5 shrink-0 transition-transform duration-150 ${
            expanded ? 'rotate-180' : ''
          }`}
        />
      </button>

      {expanded && (
        <ol className="list-none px-3 pb-2.5 pt-0.5 space-y-0">
          {view.rows.map(({ step, count, totalDurationMs }, idx) => {
            const isLast = idx === view.rows.length - 1;
            const isRetrieverOrModel = step.toolName.includes('retriever');
            const statusText =
              step.status === 'running'
                ? translate("进行中")
                : step.status === 'error'
                ? translate("失败")
                : translate("已完成");
            return (
              <li key={step.id} className="relative flex gap-2.5 py-1.5 min-w-0">
                {/* Vertical hairline connector matching UniApp-personal AgentExecutionTimeline */}
                {!isLast && (
                  <span
                    aria-hidden="true"
                    className="pointer-events-none absolute top-[24px] bottom-[-6px] left-[8px] w-px bg-[var(--plip-border-strong)]"
                  />
                )}
                <span
                  aria-hidden="true"
                  className={`relative z-[1] mt-0.5 flex h-[17px] w-[17px] shrink-0 items-center justify-center rounded-full ${
                    step.status === 'error'
                      ? 'bg-[var(--plip-danger-soft)] text-[var(--plip-danger)]'
                      : 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                  }`}
                >
                  {step.status === 'running' ? (
                    <LoaderCircle className="h-3 w-3 animate-spin" />
                  ) : step.status === 'error' ? (
                    <CircleAlert className="h-3 w-3" />
                  ) : (
                    <Check className="h-3 w-3" />
                  )}
                </span>

                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5 leading-5">
                    {isRetrieverOrModel ? (
                      <Bot className="h-3 w-3 shrink-0 text-[var(--plip-ink-muted)]" />
                    ) : (
                      <Wrench className="h-3 w-3 shrink-0 text-[var(--plip-ink-muted)]" />
                    )}
                    <strong className="text-[12px] font-medium text-[var(--plip-ink)] break-words">
                      {localizeLabel(step.toolLabel)}
                    </strong>
                    {count > 1 && (
                      <span className="rounded-full bg-[var(--plip-accent-soft)] px-1.5 py-0.5 text-[10px] tabular-nums text-[var(--plip-accent)]">
                        ×{count}
                      </span>
                    )}
                    <span
                      className={`ml-auto text-[11px] whitespace-nowrap ${
                        step.status === 'error'
                          ? 'text-[var(--plip-danger)]'
                          : step.status === 'running'
                          ? 'text-[var(--plip-accent)]'
                          : 'text-[var(--plip-ink-muted)]'
                      }`}
                    >
                      {statusText}
                    </span>
                    {totalDurationMs > 0 && (
                      <span className="font-mono text-[10.5px] tabular-nums text-[var(--plip-ink-muted)]">
                        {formatDuration(totalDurationMs)}
                      </span>
                    )}
                  </div>
                  {(step.resultSummary || step.argsSummary) && (
                    <p
                      className={`mt-0.5 text-[11.5px] leading-relaxed break-words ${
                        step.status === 'error' ? 'text-[var(--plip-danger)]' : 'text-[var(--plip-ink-muted)]'
                      }`}
                    >
                      {step.resultSummary || step.argsSummary}
                    </p>
                  )}
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
