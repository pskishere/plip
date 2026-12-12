import React, { useEffect, useId, useMemo, useState } from 'react';

let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null;
function loadMermaid() {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import('mermaid');
  }
  return mermaidModulePromise;
}

function MermaidDiagramBlock({ code }: { code: string }) {
  const reactId = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const trimmed = code.trim();
    if (!trimmed) return;
    const timer = window.setTimeout(async () => {
      try {
        const mod = await loadMermaid();
        const mermaid = mod.default;
        const isDark = document.documentElement.classList.contains('dark');
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          theme: isDark ? 'dark' : 'neutral',
          fontFamily: 'inherit',
        });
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
  }, [code, reactId]);

  if (failed || !svg) {
    return (
      <div className="overflow-hidden rounded-lg bg-[var(--plip-code-bg)]">
        <div className="border-b border-[var(--plip-border)] px-3 py-1 text-[10.5px] font-mono text-[var(--plip-ink-muted)]">
          {failed ? 'mermaid' : 'mermaid · …'}
        </div>
        <pre className="overflow-x-auto p-3 font-mono text-[12px] leading-relaxed">
          <code>{code}</code>
        </pre>
      </div>
    );
  }

  return (
    <div
      className="overflow-x-auto rounded-xl border border-[var(--plip-border)] bg-[var(--plip-surface)] p-3 [&_svg]:mx-auto [&_svg]:h-auto [&_svg]:max-w-full"
      // Rendered with Mermaid securityLevel: 'strict'.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

interface TextToken {
  kind: 'text' | 'strong' | 'code';
  text: string;
}

type MdBlock =
  | { kind: 'paragraph'; tokens: TextToken[] }
  | { kind: 'heading'; level: 3 | 4 | 5; tokens: TextToken[] }
  | { kind: 'quote'; tokens: TextToken[] }
  | { kind: 'list'; ordered: boolean; start: number; items: TextToken[][] }
  | { kind: 'code'; language: string; text: string }
  | {
      kind: 'table';
      headers: TextToken[][];
      alignments: Array<'left' | 'center' | 'right'>;
      rows: TextToken[][][];
    };

function tokenizeInline(line: string): TextToken[] {
  const tokens: TextToken[] = [];
  const regex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'text', text: line.slice(lastIndex, match.index) });
    }
    const raw = match[0];
    if (raw.startsWith('**') && raw.endsWith('**')) {
      tokens.push({ kind: 'strong', text: raw.slice(2, -2) });
    } else if (raw.startsWith('`') && raw.endsWith('`')) {
      tokens.push({ kind: 'code', text: raw.slice(1, -1) });
    }
    lastIndex = match.index + raw.length;
  }
  if (lastIndex < line.length) {
    tokens.push({ kind: 'text', text: line.slice(lastIndex) });
  }
  return tokens;
}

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
      if (i < lines.length) i += 1;
      blocks.push({ kind: 'code', language, text: codeLines.join('\n') });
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

function inlineText(text: string, renderCitation?: CitationRenderer) {
  if (!renderCitation) return text;
  return text.split(/(\[[1-9]\d{0,3}\])/g).map((part, i) => i % 2 === 0 ? part : (
    <React.Fragment key={i}>{renderCitation(Number(part.slice(1, -1))) ?? part}</React.Fragment>
  ));
}

function InlineTokens({ tokens, renderCitation }: { tokens: readonly TextToken[]; renderCitation?: CitationRenderer }) {
  return (
    <>
      {tokens.map((tk, idx) => {
        if (tk.kind === 'strong') {
          return (
            <strong key={idx} className="font-semibold text-[var(--plip-ink)]">
              {inlineText(tk.text, renderCitation)}
            </strong>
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
        return <React.Fragment key={idx}>{inlineText(tk.text, renderCitation)}</React.Fragment>;
      })}
    </>
  );
}

export function AgentMessageMarkdown({ content, renderCitation }: { content: string; renderCitation?: CitationRenderer }) {
  const blocks = useMemo(() => parseMarkdownBlocks(content), [content]);

  return (
    <div className="min-w-0 max-w-full space-y-2 text-[13.5px] leading-[1.68] text-[var(--plip-ink)] break-words">
      {blocks.map((block, index) => {
        if (block.kind === 'paragraph') {
          return (
            <p key={index} className="whitespace-pre-wrap">
              <InlineTokens renderCitation={renderCitation} tokens={block.tokens} />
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
              <InlineTokens renderCitation={renderCitation} tokens={block.tokens} />
            </h4>
          );
        }
        if (block.kind === 'quote') {
          return (
            <blockquote
              key={index}
              className="rounded-lg bg-[var(--plip-quote-bg)] px-3 py-2 text-[12.5px] leading-relaxed text-[var(--plip-ink-soft)] whitespace-pre-wrap"
            >
              <InlineTokens renderCitation={renderCitation} tokens={block.tokens} />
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
                    <InlineTokens renderCitation={renderCitation} tokens={item} />
                  </li>
                ))}
              </ol>
            );
          }
          return (
            <ul key={index} className="list-disc pl-5 space-y-1 text-[13px] leading-relaxed">
              {block.items.map((item, j) => (
                <li key={j} className="whitespace-pre-wrap">
                  <InlineTokens renderCitation={renderCitation} tokens={item} />
                </li>
              ))}
            </ul>
          );
        }
        if (block.kind === 'code') {
          if (block.language.toLowerCase() === 'mermaid') {
            return <MermaidDiagramBlock key={index} code={block.text} />;
          }
          return (
            <div
              key={index}
              className="overflow-hidden rounded-lg bg-[var(--plip-code-bg)]"
            >
              {block.language && (
                <div className="border-b border-[var(--plip-border)] px-3 py-1 text-[10.5px] font-mono text-[var(--plip-ink-muted)]">
                  {block.language}
                </div>
              )}
              <pre className="overflow-x-auto p-3 font-mono text-[12px] leading-relaxed">
                <code>{block.text}</code>
              </pre>
            </div>
          );
        }
        if (block.kind === 'table') {
          return (
            <div
              key={index}
              className="max-w-full overflow-x-auto rounded-lg bg-[var(--plip-paper)]"
            >
              <table className="w-full min-w-max border-collapse text-[12px] leading-relaxed">
                <thead>
                  <tr className="bg-[var(--plip-surface-muted)]">
                    {block.headers.map((cell, ci) => (
                      <th
                        key={ci}
                        style={{ textAlign: block.alignments[ci] ?? 'left' }}
                        className="border-b border-r last:border-r-0 border-[var(--plip-border)] px-2.5 py-1.5 font-semibold"
                      >
                        <InlineTokens renderCitation={renderCitation} tokens={cell} />
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map((row, ri) => (
                    <tr key={ri} className="border-b last:border-b-0 border-[var(--plip-border)]">
                      {row.map((cell, ci) => (
                        <td
                          key={ci}
                          style={{ textAlign: block.alignments[ci] ?? 'left' }}
                          className="border-r last:border-r-0 border-[var(--plip-border)] px-2.5 py-1.5 align-top max-w-[260px]"
                        >
                          <InlineTokens renderCitation={renderCitation} tokens={cell} />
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
}
