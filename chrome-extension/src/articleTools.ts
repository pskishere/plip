import type { BookBlock, BookMeta, ChapterData } from '../../src/types/book';

/**
 * Clean noisy browser-tab title suffixes (unread counters, site brand tails)
 * while preserving the genuine article title.
 */
export function cleanWebArticleTitle(rawTitle: string, publisher?: string, url?: string): string {
  let title = (rawTitle || '').replace(/\s+/g, ' ').trim();
  if (!title) return rawTitle;

  // Strip leading unread counters like "(3) " or "[12] ".
  title = title.replace(/^(?:\(\d+\+?\)|\[\d+\+?\])\s+/, '');

  const hostBrand = (() => {
    try {
      const host = new URL(url || '').hostname.replace(/^www\./i, '');
      return host.split('.')[0] || '';
    } catch {
      return '';
    }
  })();

  const brandCandidates = [
    publisher?.trim(),
    hostBrand,
    '知乎',
    '哔哩哔哩',
    'bilibili',
    '少数派',
    '掘金',
    '稀土掘金',
    '语雀',
    '微信公众平台',
    'Gmail',
    'Medium',
    'GitHub',
    'Substack',
    'Wikipedia',
    '维基百科',
    '小红书',
    '豆瓣',
    'CSDN博客',
    '博客园',
    '简书',
  ].filter((item): item is string => Boolean(item && item.length >= 2));

  // Trim trailing " - SiteName", " | SiteName", " _ SiteName", " — SiteName".
  for (const sep of [' - ', ' | ', ' — ', ' – ', ' _ ', ' · ', '-']) {
    const idx = title.lastIndexOf(sep);
    if (idx <= 8) continue;
    const tail = title.slice(idx + sep.length).trim();
    const head = title.slice(0, idx).trim();
    if (head.length < 4 || tail.length > 40) continue;
    const tailLower = tail.toLowerCase();
    const matchesBrand = brandCandidates.some(
      (b) => tailLower === b.toLowerCase() || tailLower.includes(b.toLowerCase()),
    );
    if (matchesBrand) {
      title = head;
      break;
    }
  }

  return title.trim() || rawTitle.trim();
}

function blockToMarkdown(block: BookBlock): string {
  switch (block.type) {
    case 'heading': {
      const level = Math.max(1, Math.min(6, block.level || 2));
      return `${'#'.repeat(level)} ${block.text.trim()}`;
    }
    case 'paragraph':
      return block.text.trim();
    case 'quote':
      return block.text
        .trim()
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
    case 'code': {
      const lang = (block.language || '').trim();
      return `\`\`\`${lang}\n${block.text.replace(/\n+$/, '')}\n\`\`\``;
    }
    case 'list-item': {
      const prefix = block.ordered ? (block.marker?.trim() || '1.') : '-';
      return `${prefix} ${block.text.trim()}`;
    }
    case 'table': {
      const headers = block.headers ?? [];
      const rows = block.rows ?? [];
      const colCount = Math.max(
        headers.length,
        ...rows.map((r) => r.length),
      );
      if (colCount === 0) return '';
      const esc = (cell: string) => cell.replace(/\|/g, '\\|').replace(/\n+/g, ' ').trim();
      const pad = (cells: string[]) => Array.from({ length: colCount }, (_, i) => esc(cells[i] ?? ''));
      const headerRow = headers.length > 0 ? pad(headers) : pad(rows[0] ?? []);
      const bodyRows = headers.length > 0 ? rows : rows.slice(1);
      const lines = [
        `| ${headerRow.join(' | ')} |`,
        `| ${headerRow.map(() => '---').join(' | ')} |`,
        ...bodyRows.map((row) => `| ${pad(row).join(' | ')} |`),
      ];
      return lines.join('\n');
    }
    case 'image': {
      const alt = (block.alt || block.caption || 'image').replace(/[\[\]]/g, '').trim();
      const cap = block.caption && block.caption !== block.alt ? `\n*${block.caption.trim()}*` : '';
      return `![${alt}](${block.src})${cap}`;
    }
    case 'divider':
      return '---';
    default:
      return '';
  }
}

export function articleChaptersToMarkdown(book: BookMeta, chapters: ChapterData[]): string {
  const sections: string[] = [];
  const metaLines: string[] = [];
  if (book.author) metaLines.push(`> Author: ${book.author}`);
  if (book.sourceUrl) metaLines.push(`> Source: ${book.sourceUrl}`);

  const hasLeadingH1 = chapters[0]?.blocks[0]?.type === 'heading'
    && chapters[0].blocks[0].level === 1;
  if (!hasLeadingH1 && book.title) {
    sections.push(`# ${book.title}`);
  }
  if (metaLines.length > 0) {
    sections.push(metaLines.join('\n'));
  }

  for (const chapter of chapters) {
    for (const block of chapter.blocks) {
      const md = blockToMarkdown(block).trim();
      if (md) sections.push(md);
    }
  }

  return `${sections.join('\n\n')}\n`;
}
