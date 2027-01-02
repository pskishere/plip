import type { HighlightColor, HighlightStyle } from '../../types/book';

export const HIGHLIGHT_COLORS: Array<{ id: HighlightColor; label: string; hex: string }> = [
  { id: 'blue', label: '晴空蓝', hex: '#1b88ee' },
  { id: 'amber', label: '暖光黄', hex: '#f59e0b' },
  { id: 'pink', label: '绯樱粉', hex: '#ec4899' },
  { id: 'green', label: '青草绿', hex: '#10b981' },
  { id: 'purple', label: '丁香紫', hex: '#8b5cf6' },
];

export const HIGHLIGHT_STYLES: Array<{ id: HighlightStyle; label: string }> = [
  { id: 'wavy', label: '波浪线' },
  { id: 'underline', label: '直线' },
  { id: 'highlight', label: '马克笔' },
];
