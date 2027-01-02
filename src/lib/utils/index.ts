import { formatDate, formatNumber, getLocale, translate } from '../i18n';

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatCharCount(chars: number): string {
  if (getLocale() === 'en') return translate('{chars} 字', { chars: formatNumber(chars) });
  if (chars < 1000) return translate('{chars} 字', { chars });
  if (chars < 10000) return translate('{value1} 千字', { value1: (chars / 1000).toFixed(1) });
  return translate('{value1} 万字', { value1: (chars / 10000).toFixed(1) });
}

export function formatDuration(seconds: number): string {
  if (seconds < 60) return translate('不足 1 分钟');
  const mins = Math.floor(seconds / 60);
  if (mins < 60) return translate('{mins} 分钟', { mins });
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? translate('{hours} 小时 {remMins} 分钟', { hours, remMins }) : translate('{hours} 小时', { hours });
}

export function formatRelativeTime(timestamp?: number): string {
  if (!timestamp) return translate('尚未阅读');
  const diff = Date.now() - timestamp;
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return translate('刚刚');
  if (mins < 60) return translate('{mins} 分钟前', { mins });
  const hours = Math.floor(mins / 60);
  if (hours < 24) return translate('{hours} 小时前', { hours });
  const days = Math.floor(hours / 24);
  if (days < 30) return translate('{days} 天前', { days });
  return formatDate(timestamp);
}

export function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

export function uid(prefix = 'id'): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Local-timezone YYYY-MM-DD key (avoids UTC midnight-8AM off-by-one day bugs in China!).
 */
export function getLocalDateKey(date: Date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}
