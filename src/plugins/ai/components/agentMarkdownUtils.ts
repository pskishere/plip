export type InlineMarkdownToken =
  | { kind: 'text' | 'strong' | 'em' | 'code'; text: string }
  | { kind: 'link'; text: string; url: string };

export function safeExternalHref(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // ignore malformed URL
  }
  return null;
}

const GENERIC_LINK_LABEL_RE =
  /^(?:原文|查看原文|原文链接|文章链接|原链接|链接|查看链接|打开链接|打开网页|点击查看|查看|来源|出处|详情|查看详情|直达|传送门|原帖|原推|原文章|link|url|source|original|open|view|read|read more|article|post|thread|here|details?)(?:\s*[↗→>])?$/i;

/**
 * Format display text for an AI Markdown link:
 * - Generic placeholder labels like "原文" / "链接" / "Link" display the clean URL directly
 *   so link columns and references are immediately recognizable at a glance.
 * - Descriptive labels (e.g. article titles or "官网") are preserved as-is.
 */
export function formatDisplayLinkLabel(label: string, url: string): string {
  const trimmed = label.trim();
  const cleanUrl = url.replace(/^https?:\/\//i, '').replace(/\/$/, '');
  if (!trimmed || GENERIC_LINK_LABEL_RE.test(trimmed)) {
    return cleanUrl || url;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.replace(/^https?:\/\//i, '').replace(/\/$/, '') || trimmed;
  }
  return trimmed;
}

/**
 * Tokenizes inline Markdown links, bare `http(s)://` URLs, `**bold**`, `*italic*`, and `` `code` ``.
 * Intentionally avoids `_italic_` so snake_case identifiers stay untouched,
 * and requires non-space boundaries inside `*...*` so math like `2 * 3 * 4`
 * is never treated as emphasis.
 */
export function tokenizeInlineMarkdown(line: string): InlineMarkdownToken[] {
  const tokens: InlineMarkdownToken[] = [];
  const regex =
    /(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)|https?:\/\/[^\s<>()[\]{}"'`]+|\*\*[^*\n]+?\*\*|`[^`\n]+`|\*[^\s*](?:[^*\n]*?[^\s*])?\*)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      tokens.push({ kind: 'text', text: line.slice(lastIndex, match.index) });
    }
    const raw = match[0];
    if (raw.startsWith('[')) {
      const linkMatch = /^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(raw);
      const href = linkMatch ? safeExternalHref(linkMatch[2]) : null;
      if (linkMatch && href) {
        tokens.push({ kind: 'link', text: linkMatch[1], url: href });
      } else {
        tokens.push({ kind: 'text', text: raw });
      }
    } else if (/^https?:\/\//i.test(raw)) {
      const trimmedRaw = raw.replace(/[.,;:!?。，；：！？、）》」』]+$/, '');
      const trailing = raw.slice(trimmedRaw.length);
      const href = safeExternalHref(trimmedRaw);
      if (href) {
        tokens.push({ kind: 'link', text: trimmedRaw, url: href });
        if (trailing) tokens.push({ kind: 'text', text: trailing });
      } else {
        tokens.push({ kind: 'text', text: raw });
      }
    } else if (raw.startsWith('**') && raw.endsWith('**') && raw.length > 4) {
      tokens.push({ kind: 'strong', text: raw.slice(2, -2) });
    } else if (raw.startsWith('`') && raw.endsWith('`') && raw.length > 2) {
      tokens.push({ kind: 'code', text: raw.slice(1, -1) });
    } else if (raw.startsWith('*') && raw.endsWith('*') && raw.length > 2) {
      tokens.push({ kind: 'em', text: raw.slice(1, -1) });
    } else {
      tokens.push({ kind: 'text', text: raw });
    }
    lastIndex = match.index + raw.length;
  }
  if (lastIndex < line.length) {
    tokens.push({ kind: 'text', text: line.slice(lastIndex) });
  }
  return tokens;
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const cells = trimmed.split('|').map((c) => c.trim());
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function splitTopLevelMarkdownUnits(content: string): string[] {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const units: string[] = [];
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    // Indivisible fenced code block
    if (trimmed.startsWith('```')) {
      const start = i;
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        i += 1;
      }
      if (i < lines.length) i += 1;
      units.push(lines.slice(start, i).join('\n'));
      continue;
    }

    // Indivisible Markdown table block
    if (
      trimmed.includes('|')
      && i + 1 < lines.length
      && lines[i + 1].includes('|')
      && isTableSeparatorLine(lines[i + 1])
    ) {
      const start = i;
      i += 2;
      while (i < lines.length && lines[i].trim().includes('|') && lines[i].trim() !== '') {
        i += 1;
      }
      units.push(lines.slice(start, i).join('\n'));
      continue;
    }

    // Normal paragraph / list / quote / heading unit up to blank line or next code/table
    const start = i;
    i += 1;
    while (
      i < lines.length
      && lines[i].trim() !== ''
      && !lines[i].trim().startsWith('```')
      && !(
        lines[i].trim().includes('|')
        && i + 1 < lines.length
        && lines[i + 1].includes('|')
        && isTableSeparatorLine(lines[i + 1])
      )
    ) {
      i += 1;
    }
    units.push(lines.slice(start, i).join('\n'));
  }

  return units;
}

/**
 * Folds long Markdown replies strictly on complete block boundaries so tables,
 * fenced code blocks, links, and inline formatting are never sliced mid-syntax.
 */
export function computeFoldedMarkdownPreview(
  content: string,
  thresholdChars = 1100,
  targetChars = 760,
): { folded: boolean; preview: string } {
  if (content.length <= thresholdChars) {
    return { folded: false, preview: content };
  }

  const units = splitTopLevelMarkdownUnits(content);
  if (units.length <= 1) {
    // Single giant table or code block: never break its syntax mid-block.
    const only = units[0] ?? content;
    if (only.trimStart().startsWith('```') || (only.includes('|') && only.split('\n').some(isTableSeparatorLine))) {
      return { folded: false, preview: content };
    }
    const cut = content.lastIndexOf('\n', targetChars);
    const splitAt = cut >= Math.floor(targetChars * 0.5) ? cut : targetChars;
    if (content.length - splitAt < 180) {
      return { folded: false, preview: content };
    }
    return { folded: true, preview: `${content.slice(0, splitAt).trimEnd()}…` };
  }

  const kept: string[] = [];
  let total = 0;
  for (let idx = 0; idx < units.length; idx += 1) {
    const unit = units[idx];
    const nextTotal = total + (kept.length > 0 ? 2 : 0) + unit.length;
    if (kept.length === 0) {
      kept.push(unit);
      total = nextTotal;
      continue;
    }
    // Keep a following compact table/block when the intro is short so the fold doesn't hide the main answer.
    const shortLeadAllowance = total < 280 && nextTotal <= Math.round(thresholdChars * 1.15);
    if (nextTotal <= targetChars || shortLeadAllowance) {
      kept.push(unit);
      total = nextTotal;
    } else {
      break;
    }
  }

  if (kept.length >= units.length) {
    return { folded: false, preview: content };
  }
  // Never leave a dangling section heading at the bottom of a folded preview.
  while (kept.length > 1 && /^#{1,6}\s+/.test(kept[kept.length - 1].trim())) {
    kept.pop();
  }
  const preview = kept.join('\n\n');
  if (content.length - preview.length < 180) {
    return { folded: false, preview: content };
  }
  return { folded: true, preview };
}
