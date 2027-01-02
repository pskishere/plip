import { useEffect, useRef, useState } from 'react';
import {
  isSafePublicHttpsUrl,
  MAX_UI_TREE_DEPTH,
  PLIP_UI_SPEC_VERSION,
  type PlipUiAction,
  type PlipUiActionBarNode,
  type PlipUiActionButton,
  type PlipUiCardNode,
  type PlipUiCitationCardNode,
  type PlipUiComparisonTableNode,
  type PlipUiNode,
  type PlipUiQuizCardNode,
  type PlipUiSpec,
  type PlipUiTone,
} from '../../core/plugins/declarativeUi';
import { getLocale } from '../../lib/i18n';
import {
  BookOpen,
  Check,
  CheckCircle2,
  CircleAlert,
  Copy,
  ExternalLink,
  RotateCcw,
  Send,
} from '../icons/IconfontIcons';
import { Badge } from './Badge';
import { Button } from './Button';

export interface DeclarativeUiRendererProps {
  spec: PlipUiSpec;
  onAction?: (action: PlipUiAction) => void;
  className?: string;
}

interface UiLabels {
  copied: string;
  correct: string;
  incorrect: string;
  reset: string;
  jumpSource: string;
  explanation: string;
}

function getUiLabels(): UiLabels {
  const locale = getLocale();
  if (locale === 'zh-CN') {
    return {
      copied: '已复制',
      correct: '回答正确',
      incorrect: '再想想',
      reset: '重试',
      jumpSource: '直达原文',
      explanation: '解析',
    };
  }
  if (locale === 'zh-TW') {
    return {
      copied: '已複製',
      correct: '回答正確',
      incorrect: '再想想',
      reset: '重試',
      jumpSource: '前往原文',
      explanation: '解析',
    };
  }
  if (locale === 'ja') {
    return {
      copied: 'コピー済み',
      correct: '正解',
      incorrect: '不正解',
      reset: 'やり直す',
      jumpSource: '原文へ',
      explanation: '解説',
    };
  }
  return {
    copied: 'Copied',
    correct: 'Correct',
    incorrect: 'Incorrect',
    reset: 'Reset',
    jumpSource: 'Go to passage',
    explanation: 'Explanation',
  };
}

const CARD_TONE_CLASSES: Record<PlipUiTone, string> = {
  neutral: 'plip-eink-card bg-[var(--plip-surface-muted)]',
  accent: 'plip-eink-card bg-[var(--plip-accent-soft)]',
  success: 'plip-eink-card bg-[var(--plip-success-soft)]',
  warning: 'plip-eink-card bg-[var(--plip-warning-soft)]',
};

const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F'] as const;

function CardNodeView({
  node,
  depth,
  onAction,
  labels,
}: {
  node: PlipUiCardNode;
  depth: number;
  onAction?: (action: PlipUiAction) => void;
  labels: UiLabels;
}) {
  const tone = node.tone ?? 'neutral';
  const hasHeader = Boolean(node.title || node.subtitle || node.badge);

  return (
    <section
      className={`min-w-0 rounded-xl p-3 text-[var(--plip-ink)] ${CARD_TONE_CLASSES[tone]}`}
    >
      {hasHeader && (
        <header
          className={`flex items-start justify-between gap-2 ${
            node.children.length > 0 ? 'mb-2.5' : ''
          }`}
        >
          <div className="min-w-0 flex-1">
            {node.title && (
              <h4 className="text-[13.5px] font-semibold leading-snug text-[var(--plip-ink)] break-words">
                {node.title}
              </h4>
            )}
            {node.subtitle && (
              <p className="mt-0.5 text-[11.5px] leading-snug text-[var(--plip-ink-muted)] break-words">
                {node.subtitle}
              </p>
            )}
          </div>
          {node.badge && (
            <Badge tone={tone} size="sm" className="mt-0.5 shrink-0">
              {node.badge}
            </Badge>
          )}
        </header>
      )}
      {node.children.length > 0 && (
        <div className="min-w-0 space-y-2">
          {node.children.map((child, idx) => (
            <UiNodeView
              key={idx}
              node={child}
              depth={depth + 1}
              onAction={onAction}
              labels={labels}
            />
          ))}
        </div>
      )}
    </section>
  );
}

function ComparisonTableNodeView({ node }: { node: PlipUiComparisonTableNode }) {
  const colCount = Math.max(
    node.headers.length,
    ...node.rows.map((row) => row.length),
  );

  return (
    <div className="plip-eink-card max-w-full overflow-x-auto rounded-xl bg-[var(--plip-surface-muted)]">
      <table className="w-full min-w-max border-collapse text-left text-[12px] leading-relaxed">
        {node.caption && (
          <caption className="caption-top bg-[var(--plip-surface-muted)] px-2.5 py-1.5 text-left text-[11.5px] font-medium text-[var(--plip-ink-muted)]">
            {node.caption}
          </caption>
        )}
        <thead>
          <tr className="bg-[var(--plip-ctrl-fill)]">
            {Array.from({ length: colCount }, (_, ci) => (
              <th
                key={ci}
                scope="col"
                className="px-2.5 py-1.5 text-[11.5px] font-semibold text-[var(--plip-ink)] whitespace-nowrap"
              >
                {node.headers[ci] ?? ''}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {node.rows.map((row, ri) => (
            <tr
              key={ri}
              className="odd:bg-[var(--plip-surface)] even:bg-[var(--plip-surface-muted)]"
            >
              {Array.from({ length: colCount }, (_, ci) => (
                <td
                  key={ci}
                  className="px-2.5 py-1.5 align-top text-[var(--plip-ink-soft)] max-w-[240px] whitespace-pre-wrap break-words"
                >
                  {row[ci] ?? ''}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CitationCardNodeView({
  node,
  onAction,
  labels,
}: {
  node: PlipUiCitationCardNode;
  onAction?: (action: PlipUiAction) => void;
  labels: UiLabels;
}) {
  const handleJump = () => {
    onAction?.({ type: 'jump_citation', refIndex: node.refIndex });
  };

  return (
    <div className="plip-eink-card min-w-0 rounded-xl bg-[var(--plip-surface-muted)] p-2.5">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 text-[11.5px]">
          <span className="shrink-0 rounded-md bg-[var(--plip-accent-soft)] px-1.5 py-0.5 font-mono text-[11px] font-semibold text-[var(--plip-accent)]">
            [{node.refIndex}]
          </span>
          {node.bookTitle && (
            <span className="font-medium text-[var(--plip-ink)] [overflow-wrap:anywhere]">
              {node.bookTitle}
            </span>
          )}
          {node.chapterTitle && (
            <span className="text-[var(--plip-ink-muted)] [overflow-wrap:anywhere]">
              {node.bookTitle ? '· ' : ''}
              {node.chapterTitle}
            </span>
          )}
        </div>
        <Button variant="soft" size="xs" onClick={handleJump} className="shrink-0">
          <BookOpen className="size-3.5 shrink-0" />
          <span>{node.label || labels.jumpSource}</span>
        </Button>
      </div>
      <blockquote className="mt-2 rounded-lg bg-[var(--plip-quote-bg)] px-2.5 py-1.5 text-[12px] leading-relaxed text-[var(--plip-ink-soft)] whitespace-pre-wrap break-words">
        {node.quote}
      </blockquote>
    </div>
  );
}

function QuizCardNodeView({
  node,
  labels,
}: {
  node: PlipUiQuizCardNode;
  labels: UiLabels;
}) {
  const [selectedIndex, setSelectedIndex] = useState<number | null>(null);
  const answered = selectedIndex !== null;
  const isCorrect = selectedIndex === node.answerIndex;

  return (
    <div className="plip-eink-card min-w-0 rounded-xl bg-[var(--plip-surface-muted)] p-3">
      <p className="text-[13px] font-semibold leading-snug text-[var(--plip-ink)] whitespace-pre-wrap break-words">
        {node.question}
      </p>

      <div className="mt-2.5 space-y-1.5" role="group" aria-label={node.question}>
        {node.options.map((option, idx) => {
          const isSelected = selectedIndex === idx;
          const isAnswer = idx === node.answerIndex;

          let optionStyle =
            'bg-[var(--plip-surface)] text-[var(--plip-ink)] shadow-[var(--plip-elev-ctrl)] hover:bg-[var(--plip-surface-hover)] cursor-pointer';
          if (answered) {
            if (isAnswer) {
              optionStyle =
                'bg-[var(--plip-success-soft)] text-[var(--plip-success-ink)]';
            } else if (isSelected) {
              optionStyle =
                'bg-[var(--plip-danger-soft)] text-[var(--plip-danger)]';
            } else {
              optionStyle =
                'bg-[var(--plip-surface)] text-[var(--plip-ink-muted)] opacity-70';
            }
          }

          return (
            <button
              key={idx}
              type="button"
              disabled={answered}
              aria-pressed={isSelected}
              onClick={() => setSelectedIndex(idx)}
              className={`flex w-full items-start gap-2 rounded-xl px-2.5 py-2 text-left text-[12.5px] leading-snug transition-colors ${optionStyle}`}
            >
              <span className="mt-0.5 inline-flex size-4.5 shrink-0 items-center justify-center rounded-full bg-current/10 text-[11px] font-semibold">
                {OPTION_LETTERS[idx] ?? String(idx + 1)}
              </span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{option}</span>
              {answered && isAnswer && (
                <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
              )}
              {answered && isSelected && !isAnswer && (
                <CircleAlert className="mt-0.5 size-4 shrink-0" />
              )}
            </button>
          );
        })}
      </div>

      {answered && (
        <div className="mt-3 space-y-2">
          <div className="flex items-center justify-between gap-2">
            <Badge tone={isCorrect ? 'success' : 'warning'} size="sm">
              {isCorrect ? (
                <CheckCircle2 className="size-3 shrink-0" />
              ) : (
                <CircleAlert className="size-3 shrink-0" />
              )}
              <span>{isCorrect ? labels.correct : labels.incorrect}</span>
            </Badge>
            <Button variant="secondary" size="xs" onClick={() => setSelectedIndex(null)}>
              <RotateCcw className="size-3 shrink-0" />
              <span>{labels.reset}</span>
            </Button>
          </div>
          {node.explanation && (
            <div className="rounded-lg bg-[var(--plip-quote-bg)] px-2.5 py-2 text-[12px] leading-relaxed text-[var(--plip-ink-soft)] whitespace-pre-wrap break-words">
              <span className="mr-1.5 font-semibold text-[var(--plip-ink)]">
                {labels.explanation}:
              </span>
              <span>{node.explanation}</span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ActionBarNodeView({
  node,
  onAction,
  labels,
}: {
  node: PlipUiActionBarNode;
  onAction?: (action: PlipUiAction) => void;
  labels: UiLabels;
}) {
  const [copiedIndex, setCopiedIndex] = useState<number | null>(null);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
    };
  }, []);

  const handleClick = (button: PlipUiActionButton, idx: number) => {
    const { action } = button;
    if (action.type === 'open_url' && !isSafePublicHttpsUrl(action.url)) {
      return;
    }
    if (action.type === 'copy_text') {
      setCopiedIndex(idx);
      if (timerRef.current !== null) {
        window.clearTimeout(timerRef.current);
      }
      if (typeof window !== 'undefined') {
        timerRef.current = window.setTimeout(() => {
          setCopiedIndex((current) => (current === idx ? null : current));
          timerRef.current = null;
        }, 1600);
      }
    }
    onAction?.(action);
  };

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {node.buttons.map((button, idx) => {
        const isCopied = button.action.type === 'copy_text' && copiedIndex === idx;
        return (
          <Button
            key={idx}
            size="xs"
            pill
            variant={button.variant ?? 'secondary'}
            onClick={() => handleClick(button, idx)}
          >
            {button.action.type === 'jump_citation' && (
              <BookOpen className="size-3.5 shrink-0" />
            )}
            {button.action.type === 'copy_text' && (
              isCopied ? (
                <Check className="size-3.5 shrink-0" />
              ) : (
                <Copy className="size-3.5 shrink-0" />
              )
            )}
            {button.action.type === 'send_prompt' && (
              <Send className="size-3.5 shrink-0" />
            )}
            {button.action.type === 'open_url' && (
              <ExternalLink className="size-3.5 shrink-0" />
            )}
            <span>{isCopied ? labels.copied : button.label}</span>
          </Button>
        );
      })}
    </div>
  );
}

function UiNodeView({
  node,
  depth,
  onAction,
  labels,
  inHorizontalStack = false,
}: {
  node: PlipUiNode;
  depth: number;
  onAction?: (action: PlipUiAction) => void;
  labels: UiLabels;
  inHorizontalStack?: boolean;
}) {
  if (depth > MAX_UI_TREE_DEPTH) {
    return null;
  }

  switch (node.type) {
    case 'card':
      return <CardNodeView node={node} depth={depth} onAction={onAction} labels={labels} />;

    case 'stack': {
      const horizontal = node.direction === 'horizontal';
      const gapClass = node.gap === 'sm' ? 'gap-1.5' : 'gap-2.5';
      return (
        <div
          className={`flex min-w-0 ${
            horizontal ? 'flex-row flex-wrap items-stretch' : 'flex-col'
          } ${gapClass}`}
        >
          {node.children.map((child, idx) => (
            <UiNodeView
              key={idx}
              node={child}
              depth={depth + 1}
              onAction={onAction}
              labels={labels}
              inHorizontalStack={horizontal}
            />
          ))}
        </div>
      );
    }

    case 'text': {
      const variant = node.variant ?? 'body';
      if (variant === 'heading') {
        return (
          <h5 className="text-[13px] font-semibold leading-snug text-[var(--plip-ink)] whitespace-pre-wrap break-words">
            {node.content}
          </h5>
        );
      }
      if (variant === 'muted') {
        return (
          <p className="text-[12px] leading-relaxed text-[var(--plip-ink-muted)] whitespace-pre-wrap break-words">
            {node.content}
          </p>
        );
      }
      if (variant === 'quote') {
        return (
          <blockquote className="rounded-lg bg-[var(--plip-quote-bg)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--plip-ink-soft)] whitespace-pre-wrap break-words">
            {node.content}
          </blockquote>
        );
      }
      return (
        <p className="text-[13px] leading-[1.62] text-[var(--plip-ink)] whitespace-pre-wrap break-words">
          {node.content}
        </p>
      );
    }

    case 'badge':
      return (
        <div className={inHorizontalStack ? 'flex items-center' : 'inline-flex'}>
          <Badge tone={node.tone ?? 'neutral'} size="sm">
            {node.label}
          </Badge>
        </div>
      );

    case 'stat':
      return (
        <div
          className={`min-w-0 rounded-xl bg-[var(--plip-surface-muted)] px-3 py-2 ${
            inHorizontalStack ? 'flex-1 basis-[7.5rem]' : ''
          }`}
        >
          <div className="text-[11px] font-medium leading-snug text-[var(--plip-ink-muted)] break-words">
            {node.label}
          </div>
          <div className="mt-0.5 text-[16px] font-semibold leading-tight tracking-tight text-[var(--plip-ink)] tabular-nums break-words">
            {node.value}
          </div>
          {node.hint && (
            <div className="mt-0.5 text-[11px] leading-snug text-[var(--plip-ink-soft)] break-words">
              {node.hint}
            </div>
          )}
        </div>
      );

    case 'comparison_table':
      return <ComparisonTableNodeView node={node} />;

    case 'citation_card':
      return <CitationCardNodeView node={node} onAction={onAction} labels={labels} />;

    case 'quiz_card':
      return <QuizCardNodeView node={node} labels={labels} />;

    case 'action_bar':
      return <ActionBarNodeView node={node} onAction={onAction} labels={labels} />;
  }
}

/**
 * Pure, XSS-safe React renderer for validated Plip Declarative UI (`plip-ui`) specs.
 * Uses only Plip `--plip-*` design tokens and never executes code or injects raw HTML.
 */
export function DeclarativeUiRenderer({
  spec,
  onAction,
  className = '',
}: DeclarativeUiRendererProps) {
  if (!spec || spec.version !== PLIP_UI_SPEC_VERSION || !spec.root) {
    return null;
  }

  const labels = getUiLabels();

  return (
    <div className={`min-w-0 max-w-full ${className}`.trim()}>
      <UiNodeView node={spec.root} depth={1} onAction={onAction} labels={labels} />
    </div>
  );
}
