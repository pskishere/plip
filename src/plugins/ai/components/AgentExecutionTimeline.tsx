import {
  Badge,
  Bot,
  Check,
  ChevronDown,
  CircleAlert,
  LoaderCircle,
  useLocale,
  Wrench,
} from '../../../core/plugins/hostSdk';
import { localizeLabel, translate } from '../i18n';
import { memo, useEffect, useId, useMemo, useRef, useState } from 'react';
import type { AgentToolStep } from '../../../types/book';

interface AgentExecutionTimelineProps {
  messageId: string;
  steps: AgentToolStep[];
  active: boolean;
  onCollapsed?: () => void;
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
export const AgentExecutionTimeline = memo(function AgentExecutionTimeline({
  messageId,
  steps,
  active,
  onCollapsed,
}: AgentExecutionTimelineProps) {
  const [expanded, setExpanded] = useState(active);
  const timelineId = useId();
  const prevActiveRef = useRef(active);
  const onCollapsedRef = useRef(onCollapsed);
  onCollapsedRef.current = onCollapsed;

  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = active;
    if (active) {
      setExpanded(true);
    } else if (wasActive) {
      setExpanded(false);
      onCollapsedRef.current?.();
    }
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
        (last.step.argsSummary ?? '') === (step.argsSummary ?? '') &&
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
      data-open={expanded ? 'true' : undefined}
      className="plip-trace-box mb-2 text-[12px]"
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={timelineId}
        onClick={() => {
          setExpanded((v) => {
            const next = !v;
            if (!next) onCollapsedRef.current?.();
            return next;
          });
        }}
        className="plip-collapse-trigger plip-trace-head min-h-[34px]"
      >
        <span className="flex min-w-0 flex-1 items-center gap-2">
          <span
            className={`flex shrink-0 items-center gap-1.5 font-medium ${
              view.status === 'error'
                ? 'text-[var(--plip-danger)]'
                : view.status === 'running'
                ? 'text-[var(--plip-accent)]'
                : 'text-[var(--plip-success-ink)]'
            }`}
          >
            {view.status === 'running' ? (
              <LoaderCircle className="h-3.5 w-3.5 motion-safe:animate-spin" />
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
            className="min-w-0 flex-1 text-[11px] leading-snug text-[var(--plip-ink-soft)] [overflow-wrap:anywhere]"
          >
            {view.label}
          </span>
        </span>

        <span className="flex shrink-0 items-center gap-1.5">
          {view.duration && (
            <span className="font-mono text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
              {view.duration}
            </span>
          )}
          <span className="plip-collapse-chev" aria-hidden="true">
            <ChevronDown className="h-3.5 w-3.5" />
          </span>
        </span>
      </button>

      <div
        id={timelineId}
        data-open={expanded ? 'true' : undefined}
        inert={!expanded || undefined}
        className="plip-collapse-body"
      >
        <div className="plip-collapse-inner">
          {expanded && (
          <ol className="list-none px-3 pb-2.5 pt-0.5">
            {view.rows.map(({ step, count, totalDurationMs }) => {
              const isRetrieverOrModel = step.toolName.includes('retriever');
              const statusText =
                step.status === 'running'
                  ? translate("进行中")
                  : step.status === 'error'
                  ? translate("失败")
                  : translate("已完成");
              return (
                <li key={step.id} className="plip-trace-step min-w-0">
                  <span
                    aria-hidden="true"
                    className={`plip-trace-dot ${
                      step.status === 'error'
                        ? 'bg-[var(--plip-danger-soft)] text-[var(--plip-danger)]'
                        : step.status === 'running'
                        ? 'bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]'
                        : 'bg-[var(--plip-success-soft)] text-[var(--plip-success-ink)]'
                    }`}
                  >
                    {step.status === 'running' ? (
                      <LoaderCircle className="h-3 w-3 motion-safe:animate-spin" />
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
                      {step.argsSummary && step.argsSummary !== translate("默认参数") && (
                        <span
                          title={step.argsSummary}
                          className="min-w-0 text-[11.5px] text-[var(--plip-ink-soft)] [overflow-wrap:anywhere]"
                        >
                          {step.argsSummary}
                        </span>
                      )}
                      {count > 1 && (
                        <Badge tone="accent" size="sm" className="tabular-nums">
                          ×{count}
                        </Badge>
                      )}
                      <span
                        className={`ml-auto text-[11px] whitespace-nowrap ${
                          step.status === 'error'
                            ? 'text-[var(--plip-danger)]'
                            : step.status === 'running'
                            ? 'text-[var(--plip-accent)]'
                            : 'text-[var(--plip-success-ink)]'
                        }`}
                      >
                        {statusText}
                      </span>
                      {totalDurationMs > 0 && (
                        <span className="font-mono text-[11px] tabular-nums text-[var(--plip-ink-muted)]">
                          {formatDuration(totalDurationMs)}
                        </span>
                      )}
                    </div>
                    {step.resultSummary && (
                      <p
                        className={`mt-0.5 text-[11.5px] leading-relaxed break-words ${
                          step.status === 'error' ? 'text-[var(--plip-danger)]' : 'text-[var(--plip-ink-muted)]'
                        }`}
                      >
                        {step.resultSummary}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
          )}
        </div>
      </div>
    </section>
  );
});
