import { translate } from '../i18n';
import { bookFileType } from './bookFormats';
export interface CoverPalette {
  id: string;
  bg: string;
  accent: string;
  text: string;
  subtext: string;
  stripe: string;
}

export const COVER_PALETTES: CoverPalette[] = [
  {
    id: 'plip-blue',
    bg: 'linear-gradient(155deg, #2B6CB0 0%, #1A4373 100%)',
    accent: '#90CDF4',
    text: '#FFFFFF',
    subtext: 'rgba(255,255,255,0.75)',
    stripe: 'rgba(255,255,255,0.14)',
  },
  {
    id: 'ink-slate',
    bg: 'linear-gradient(155deg, #334155 0%, #1E293B 100%)',
    accent: '#CBD5E1',
    text: '#F8FAFC',
    subtext: 'rgba(248,250,252,0.72)',
    stripe: 'rgba(255,255,255,0.1)',
  },
  {
    id: 'bamboo-sage',
    bg: 'linear-gradient(155deg, #2F6B5D 0%, #1D473D 100%)',
    accent: '#A7F3D0',
    text: '#FFFFFF',
    subtext: 'rgba(255,255,255,0.74)',
    stripe: 'rgba(255,255,255,0.12)',
  },
  {
    id: 'warm-parchment',
    bg: 'linear-gradient(155deg, #F5EFE2 0%, #E7DCC6 100%)',
    accent: '#8B5E3C',
    text: '#2D241E',
    subtext: 'rgba(45,36,30,0.68)',
    stripe: 'rgba(139,94,60,0.16)',
  },
  {
    id: 'cinnabar-red',
    bg: 'linear-gradient(155deg, #9B3B3B 0%, #682121 100%)',
    accent: '#FECACA',
    text: '#FFF5F5',
    subtext: 'rgba(255,245,245,0.74)',
    stripe: 'rgba(255,255,255,0.12)',
  },
  {
    id: 'indigo-night',
    bg: 'linear-gradient(155deg, #4338CA 0%, #27207A 100%)',
    accent: '#C7D2FE',
    text: '#FFFFFF',
    subtext: 'rgba(255,255,255,0.76)',
    stripe: 'rgba(255,255,255,0.14)',
  },
  {
    id: 'ochre-gold',
    bg: 'linear-gradient(155deg, #8A6130 0%, #5B3D1A 100%)',
    accent: '#FDE68A',
    text: '#FFFBEB',
    subtext: 'rgba(255,251,235,0.75)',
    stripe: 'rgba(255,255,255,0.12)',
  },
  {
    id: 'celadon-mist',
    bg: 'linear-gradient(155deg, #E8F1F2 0%, #D1E3E6 100%)',
    accent: '#2B5B66',
    text: '#1C363D',
    subtext: 'rgba(28,54,61,0.68)',
    stripe: 'rgba(43,91,102,0.14)',
  },
];

const legacyNeutralCovers: CoverPalette[] = [
  { id: 'paper', bg: '#e9e9e9', accent: '#777777', text: '#262626', subtext: '#565656', stripe: 'rgba(0,0,0,0.1)' },
  { id: 'graphite', bg: '#525252', accent: '#cccccc', text: '#ffffff', subtext: '#e0e0e0', stripe: 'rgba(255,255,255,0.16)' },
];

export function pickCoverTheme(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  return COVER_PALETTES[hash % COVER_PALETTES.length].id;
}

export function getCoverPalette(themeId: string): CoverPalette {
  return COVER_PALETTES.find((p) => p.id === themeId)
    ?? legacyNeutralCovers.find((p) => p.id === themeId)
    ?? COVER_PALETTES[0];
}

export function parseTitleAndAuthorFromFilename(fileName: string): {
  title: string;
  author: string;
} {
  const extension = bookFileType(fileName)?.extension;
  let base = (extension ? fileName.slice(0, -extension.length - 1) : fileName)
    // Strip common archive / library site tags (Z-Library, Anna's Archive, etc.)
    .replace(/[（(][^）)]*(?:z-?lib|1lib|anna'?s?\s*archive|duxiu)[^）)]*[）)]/gi, '')
    .replace(/[,，_\s-]*(?:z_?library(?:_sk)?|1lib(?:_sk)?|annas?_?archive|libgen)[\w,，_\s-]*/gi, '')
    .replace(/[,，_\s-]+$/, '')
    .trim();

  // Deduplicate noisy underscore/comma-separated segments (e.g. "书名_副题_作者,_作者,_副题")
  if (base.includes('_') && (base.includes(',') || base.split('_').length >= 4)) {
    const rawParts = base
      .split(/[,，_]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && !/^[A-Za-z0-9]{1,8}$/.test(s));
    const unique: string[] = [];
    for (const p of rawParts) {
      if (!unique.includes(p)) unique.push(p);
    }
    const authorPart = unique.find((p) => /(主编|编著|著|编|译|作者)$/.test(p));
    const titleParts = unique.filter((p) => p !== authorPart);
    if (titleParts.length > 0) {
      return {
        title: titleParts.slice(0, 2).join(' · '),
        author: authorPart ? authorPart.replace(/(主编|编著|著|编|译|作者)$/, '$1') : '本地书籍',
      };
    }
    base = unique.join(' ');
  }

  // Pattern: 《书名》作者：XXX or 《书名》 by XXX
  const bracketMatch = base.match(/^《([^》]+)》[\s\-_]*(?:作者[:：]?\s*)?(.*)$/);
  if (bracketMatch) {
    return {
      title: bracketMatch[1].trim(),
      author: bracketMatch[2].trim() || '本地书籍',
    };
  }

  // Pattern: 书名 - 作者 or 书名—作者
  const dashMatch = base.match(/^(.+?)\s*[-—–]\s*(.+)$/);
  if (dashMatch && dashMatch[1].length >= 1 && dashMatch[2].length <= 30) {
    return {
      title: dashMatch[1].trim(),
      author: dashMatch[2].trim(),
    };
  }

  // Pattern: 书名 (作者) or 书名（作者）
  const parenMatch = base.match(/^(.+?)\s*[（(]([^）)]+)[）)]$/);
  if (parenMatch && parenMatch[2].length <= 25) {
    return {
      title: parenMatch[1].trim(),
      author: parenMatch[2].trim(),
    };
  }

  return { title: base || translate("未命名文档"), author: '本地书籍' };
}

export function createBookId(fileName: string, fileSize: number): string {
  const random = Math.random().toString(36).slice(2, 8);
  return `book_${Date.now().toString(36)}_${fileSize.toString(36)}_${random}_${fileName.length}`;
}
