import React, { useEffect, useId, useMemo, useState } from 'react';
import {
  DeclarativeUiRenderer,
  handleExternalLinkClick,
  parsePlipUiSpec,
  type PlipUiAction,
} from '../../../core/plugins/hostSdk';
import { loadMermaid } from '../../../core/plugins/hostAiSdk';
import {
  formatDisplayLinkLabel,
  tokenizeInlineMarkdown,
  type InlineMarkdownToken as TextToken,
} from './agentMarkdownUtils';

let initializedMermaidTheme: 'dark' | 'neutral' | null = null;

function readMermaidTheme(): 'dark' | 'neutral' {
  return typeof document !== 'undefined' && document.documentElement.dataset.theme === 'dark'
    ? 'dark'
    : 'neutral';
}

function MermaidDiagramBlock({ code, closed }: { code: string; closed: boolean }) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [mermaidTheme, setMermaidTheme] = useState<'dark' | 'neutral'>(readMermaidTheme);

  useEffect(() => {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return;
    const root = document.documentElement;
    const sync = () => {
      const next = readMermaidTheme();
      setMermaidTheme((prev) => (prev === next ? prev : next));
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!closed) return;
    let cancelled = false;
    const trimmed = code.trim();
    if (!trimmed) return;
    const timer = window.setTimeout(async () => {
      try {
        const mod = await loadMermaid();
        const mermaid = mod.default;
        if (initializedMermaidTheme !== mermaidTheme) {
          mermaid.initialize({
            startOnLoad: false,
            securityLevel: 'strict',
            theme: mermaidTheme,
            fontFamily: 'inherit',
          });
          initializedMermaidTheme = mermaidTheme;
        }
        const { svg: rendered } = await mermaid.render(`plip_mmd_${reactId}_${Date.now()}`, trimmed);
        if (!cancelled) {
          setSvg(rendered);
          setFailed(false);
        }
      } catch {
        if (!cancelled) {
          setFailed(true);
        }
      }
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [closed, code, reactId, mermaidTheme]);

  if (failed || !svg) {
    return (
      <div className="min-w-0 max-w-full overflow-hidden rounded-xl bg-[var(--plip-code-bg)]">
        <div className="bg-[var(--plip-ctrl-fill)] px-3 py-1 text-[11px] font-mono text-[var(--plip-ink-muted)]">
          {failed ? 'mermaid' : 'mermaid · …'}
        </div>
        <pre className="w-full max-w-full overflow-x-auto overscroll-x-contain p-3 font-mono text-[12px] leading-relaxed">
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  return (
    <div
      className="plip-eink-card w-full max-w-full overflow-x-auto overscroll-x-contain rounded-xl bg-[var(--plip-card-bg)] p-3 shadow-[var(--plip-elev-card)] [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
      // Rendered with Mermaid securityLevel: 'strict'.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

function PlipUiBlock({
  code,
  closed,
  language,
  onUiAction,
}: {
  code: string;
  closed: boolean;
  language: string;
  onUiAction?: (action: PlipUiAction) => void;
}) {
  const parsed = useMemo(() => (closed ? parsePlipUiSpec(code) : null), [closed, code]);

  if (!closed) {
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex items-center gap-2 rounded-xl bg-[var(--plip-card-bg)] px-3 py-2.5 text-[11.5px] font-mono text-[var(--plip-ink-muted)] shadow-[var(--plip-elev-card)]"
      >
        <span
          className="inline-block size-2 rounded-full bg-[var(--plip-accent)]/60 motion-safe:animate-pulse"
          aria-hidden="true"
        />
        <span>plip-ui · …</span>
      </div>
    );
  }

  if (parsed?.ok) {
    return <DeclarativeUiRenderer spec={parsed.spec} onAction={onUiAction} />;
  }

  return (
    <div className="min-w-0 max-w-full overflow-hidden rounded-xl bg-[var(--plip-code-bg)]">
      {language && (
        <div className="bg-[var(--plip-ctrl-fill)] px-3 py-1 text-[11px] font-mono text-[var(--plip-ink-muted)]">
          {language}
        </div>
      )}
      <pre className="w-full max-w-full overflow-x-auto overscroll-x-contain p-3 font-mono text-[12px] leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
}

type MdBlock =
  | { kind: 'paragraph'; tokens: TextToken[] }
  | { kind: 'heading'; level: 3 | 4 | 5; tokens: TextToken[] }
  | { kind: 'quote'; tokens: TextToken[] }
  | { kind: 'list'; ordered: boolean; start: number; items: TextToken[][] }
  | { kind: 'code'; language: string; text: string; closed: boolean }
  | {
      kind: 'table';
      headers: TextToken[][];
      alignments: Array<'left' | 'center' | 'right'>;
      rows: TextToken[][][];
    };

const tokenizeInline = tokenizeInlineMarkdown;

function parseTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((c) => c.trim());
}

function isTableSeparator(line: string): boolean {
  const cells = parseTableCells(line);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function parseMarkdownBlocks(content: string): MdBlock[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const language = trimmed.slice(3).trim();
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      const closed = i < lines.length;
      if (closed) i += 1;
      blocks.push({ kind: 'code', language, text: codeLines.join('\n'), closed });
      continue;
    }

    // Markdown table
    if (
      trimmed.includes('|') &&
      i + 1 < lines.length &&
      lines[i + 1].includes('|') &&
      isTableSeparator(lines[i + 1])
    ) {
      const headers = parseTableCells(trimmed).map(tokenizeInline);
      const alignments = parseTableCells(lines[i + 1]).map((sep) => {
        if (sep.startsWith(':') && sep.endsWith(':')) return 'center' as const;
        if (sep.endsWith(':')) return 'right' as const;
        return 'left' as const;
      });
      i += 2;
      const rows: TextToken[][][] = [];
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        rows.push(parseTableCells(lines[i]).map(tokenizeInline));
        i += 1;
      }
      blocks.push({ kind: 'table', headers, alignments, rows });
      continue;
    }

    // Headings
    const headingMatch = trimmed.match(/^(#{1,5})\s+(.*)$/);
    if (headingMatch) {
      const lvl = headingMatch[1].length <= 2 ? 3 : headingMatch[1].length === 3 ? 4 : 5;
      blocks.push({ kind: 'heading', level: lvl as 3 | 4 | 5, tokens: tokenizeInline(headingMatch[2]) });
      i += 1;
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('> ')) {
      const quoteParts: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('> ')) {
        quoteParts.push(lines[i].trim().slice(2));
        i += 1;
      }
      blocks.push({ kind: 'quote', tokens: tokenizeInline(quoteParts.join('\n')) });
      continue;
    }

    // Unordered list
    if (/^[-*•]\s+/.test(trimmed)) {
      const items: TextToken[][] = [];
      while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
        items.push(tokenizeInline(lines[i].trim().replace(/^[-*•]\s+/, '')));
        i += 1;
      }
      blocks.push({ kind: 'list', ordered: false, start: 1, items });
      continue;
    }

    // Ordered list
    const ordMatch = trimmed.match(/^(\d+)\.\s+(.*)$/);
    if (ordMatch) {
      const start = Number(ordMatch[1]) || 1;
      const items: TextToken[][] = [];
      while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
        items.push(tokenizeInline(lines[i].trim().replace(/^\d+\.\s+/, '')));
        i += 1;
      }
      blocks.push({ kind: 'list', ordered: true, start, items });
      continue;
    }

    // Paragraph (join contiguous non-empty plain lines)
    const paraLines: string[] = [trimmed];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(#{1,5}\s+|```|>\s+|[-*•]\s+|\d+\.\s+)/.test(lines[i].trim())
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }
    blocks.push({ kind: 'paragraph', tokens: tokenizeInline(paraLines.join('\n')) });
  }

  return blocks;
}

type CitationRenderer = (index: number) => React.ReactNode;

function inlineText(
  text: string,
  renderCitation?: CitationRenderer,
  renderWebCitation?: CitationRenderer
) {
  if (!renderCitation && !renderWebCitation) return text;
  return text.split(/(\[W?[1-9]\d{0,3}\])/g).map((part, i) => {
    if (i % 2 === 0) return part;
    if (part.startsWith('[W')) {
      return (
        <React.Fragment key={i}>
          {renderWebCitation?.(Number(part.slice(2, -1))) ?? part}
        </React.Fragment>
      );
    }
    return (
      <React.Fragment key={i}>
        {renderCitation?.(Number(part.slice(1, -1))) ?? part}
      </React.Fragment>
    );
  });
}

function InlineTokens({
  tokens,
  renderCitation,
  renderWebCitation,
  onOpenUrl,
}: {
  tokens: readonly TextToken[];
  renderCitation?: CitationRenderer;
  renderWebCitation?: CitationRenderer;
  onOpenUrl?: (url: string) => void;
}) {
  return (
    <>
      {tokens.map((tk, idx) => {
        if (tk.kind === 'link') {
          const displayLabel = formatDisplayLinkLabel(tk.text, tk.url);
          const isUrlDisplay = displayLabel === tk.url || displayLabel === tk.url.replace(/^https?:\/\//i, '').replace(/\/$/, '');
          return (
            <a
              key={idx}
              href={tk.url}
              title={tk.url}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(event) => {
                if (onOpenUrl && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                  event.preventDefault();
                  onOpenUrl(tk.url);
                  return;
                }
                handleExternalLinkClick(event, tk.url);
              }}
              className={`font-medium text-[var(--plip-accent)] underline decoration-[var(--plip-accent)]/40 underline-offset-2 transition hover:decoration-[var(--plip-accent)] ${
                isUrlDisplay ? 'break-all' : 'break-words'
              }`}
            >
              {displayLabel}
            </a>
          );
        }
        if (tk.kind === 'strong') {
          return (
            <strong key={idx} className="font-semibold text-[var(--plip-ink)]">
              {inlineText(tk.text, renderCitation, renderWebCitation)}
            </strong>
          );
        }
        if (tk.kind === 'em') {
          return (
            <em key={idx} className="italic">
              {inlineText(tk.text, renderCitation, renderWebCitation)}
            </em>
          );
        }
        if (tk.kind === 'code') {
          return (
            <code
              key={idx}
              className="rounded bg-[var(--plip-accent-soft)] px-1.5 py-0.5 font-mono text-[11.5px] font-medium text-[var(--plip-accent)] break-all"
            >
              {tk.text}
            </code>
          );
        }
        return <React.Fragment key={idx}>{inlineText(tk.text, renderCitation, renderWebCitation)}</React.Fragment>;
      })}
    </>
  );
}

export const AgentMessageMarkdown = React.memo(function AgentMessageMarkdown({
  content,
  renderCitation,
  renderWebCitation,
  onUiAction,
  onOpenUrl,
}: {
  content: string;
  renderCitation?: CitationRenderer;
  renderWebCitation?: CitationRenderer;
  onUiAction?: (action: PlipUiAction) => void;
  onOpenUrl?: (url: string) => void;
}) {
  const blocks = useMemo(() => parseMarkdownBlocks(content), [content]);

  return (
    <div className="min-w-0 w-full max-w-full space-y-2 text-[13.5px] leading-[1.68] text-[var(--plip-ink)] break-words">
      {blocks.map((block, index) => {
        if (block.kind === 'paragraph') {
          return (
            <p key={index} className="whitespace-pre-wrap">
              <InlineTokens renderCitation={renderCitation} renderWebCitation={renderWebCitation} onOpenUrl={onOpenUrl} tokens={block.tokens} />
            </p>
          );
        }
        if (block.kind === 'heading') {
          const cls =
            block.level === 3
              ? 'pt-1 text-[14px] font-semibold text-[var(--plip-ink)]'
              : 'pt-0.5 text-[13px] font-semibold text-[var(--plip-ink)]';
          return (
            <h4 key={index} className={cls}>
              <InlineTokens renderCitation={renderCitation} renderWebCitation={renderWebCitation} onOpenUrl={onOpenUrl} tokens={block.tokens} />
            </h4>
          );
        }
        if (block.kind === 'quote') {
          return (
            <blockquote
              key={index}
              className="rounded-lg bg-[var(--plip-quote-bg)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--plip-ink-soft)] whitespace-pre-wrap"
            >
              <InlineTokens renderCitation={renderCitation} renderWebCitation={renderWebCitation} onOpenUrl={onOpenUrl} tokens={block.tokens} />
            </blockquote>
          );
        }
        if (block.kind === 'list') {
          if (block.ordered) {
            return (
              <ol
                key={index}
                start={block.start}
                className="list-decimal pl-5 space-y-1 text-[13px] leading-relaxed"
              >
                {block.items.map((item, j) => (
                  <li key={j} className="whitespace-pre-wrap">
                    <InlineTokens renderCitation={renderCitation} renderWebCitation={renderWebCitation} onOpenUrl={onOpenUrl} tokens={item} />
                  </li>
                ))}
              </ol>
            );
          }
          return (
            <ul key={index} className="list-disc pl-5 space-y-1 text-[13px] leading-relaxed">
              {block.items.map((item, j) => (
                <li key={j} className="whitespace-pre-wrap">
                  <InlineTokens renderCitation={renderCitation} renderWebCitation={renderWebCitation} onOpenUrl={onOpenUrl} tokens={item} />
                </li>
              ))}
            </ul>
          );
        }
        if (block.kind === 'code') {
          const lang = block.language.toLowerCase();
          if (lang === 'mermaid') {
            return <MermaidDiagramBlock key={index} code={block.text} closed={block.closed} />;
          }
          if (lang === 'plip-ui') {
            return (
              <PlipUiBlock
                key={index}
                code={block.text}
                closed={block.closed}
                language={block.language}
                onUiAction={onUiAction}
              />
            );
          }
          return (
            <div
              key={index}
              className="min-w-0 max-w-full overflow-hidden rounded-xl bg-[var(--plip-code-bg)]"
            >
              {block.language && (
                <div className="bg-[var(--plip-ctrl-fill)] px-3 py-1 text-[11px] font-mono text-[var(--plip-ink-muted)]">
                  {block.language}
                </div>
              )}
              <pre className="w-full max-w-full overflow-x-auto overscroll-x-contain p-3 font-mono text-[12px] leading-relaxed">
                <code>{block.text}</code>
              </pre>
            </div>
          );
        }
        if (block.kind === 'table') {
          return (
            <div
              key={index}
              className="w-full max-w-full overflow-x-auto overscroll-x-contain rounded-xl bg-[var(--plip-surface)] shadow-[var(--plip-elev-ctrl)]"
            >
              <table className="w-full min-w-max border-collapse text-[12px] leading-relaxed">
                <thead>
                  <tr className="bg-[var(--plip-ctrl-fill)]">
                    {block.headers.map((cell, ci) => (
                      <th
                        key={ci}
                        style={{ textAlign: block.alignments[ci] ?? 'left' }}
                        className="px-2.5 py-1.5 font-semibold"
                      >
                        <InlineTokens renderCitation={renderCitation} renderWebCitation={renderWebCitation} onOpenUrl={onOpenUrl} tokens={cell} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, ri) => (
                    <tr key={ri} className="odd:bg-[var(--plip-surface)] even:bg-[var(--plip-surface-muted)]">
                      {row.map((cell, ci) => (
                        <td
                          key={ci}
                          style={{ textAlign: block.alignments[ci] ?? 'left' }}
                          className="px-2.5 py-1.5 align-top max-w-[260px]"
                        >
                          <InlineTokens renderCitation={renderCitation} renderWebCitation={renderWebCitation} onOpenUrl={onOpenUrl} tokens={cell} />
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          );
        }
        return null;
      })}
    </div>
  );
});
