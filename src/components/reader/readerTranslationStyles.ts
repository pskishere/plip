import { translationLanguages, type TranslationLanguage } from '../../lib/ai/bookTranslation';

export const languageOptions = (Object.keys(translationLanguages) as TranslationLanguage[]).map((value) => ({
  value,
  label: translationLanguages[value],
  lang: value,
}));

// Shared visual rhythm aligned with ReaderControlDrawer / AppearancePanel.
export const CONTROL_GRID_CLASS =
  'grid grid-cols-[auto_minmax(0,16.5rem)] items-center justify-between gap-x-3 gap-y-2.5';
export const CONTROL_LABEL_CLASS =
  'min-w-0 truncate text-[13px] font-medium text-[var(--plip-ink)]';
export const SWITCH_ROW_CLASS =
  'flex min-h-8.5 pointer-coarse:min-h-9 cursor-pointer items-center justify-between gap-3';
export const SEGMENTED_TRACK_CLASS =
  'grid w-full items-center gap-[3px] rounded-[10px] bg-[var(--plip-ctrl-fill)] p-[3px] text-[12px]';
export const SEGMENTED_FLEX_TRACK_CLASS =
  'flex w-full items-center gap-[3px] rounded-[10px] bg-[var(--plip-ctrl-fill)] p-[3px] text-[12px]';
export const SEGMENTED_BUTTON_CORE_CLASS =
  'plip-press-control plip-nav-hit plip-segmented-hit relative inline-flex h-7 pointer-coarse:h-7.5 min-w-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-[7.5px] text-[12px] leading-none transition-colors focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-[var(--plip-accent)]';
export const SEGMENTED_BUTTON_BASE_CLASS = `${SEGMENTED_BUTTON_CORE_CLASS} px-2`;
export const SEGMENTED_BUTTON_ACTIVE_CLASS =
  'cursor-pointer bg-[var(--plip-surface)] font-medium text-[var(--plip-ink)] shadow-[var(--plip-elev-ctrl)] dark:bg-[color-mix(in_srgb,var(--plip-surface)_92%,white_8%)]';
export const SEGMENTED_BUTTON_INACTIVE_CLASS =
  'cursor-pointer font-medium text-[var(--plip-ink-muted)] [@media(hover:hover)]:hover:text-[var(--plip-ink)]';
export const SEGMENTED_BUTTON_DISABLED_CLASS =
  'cursor-not-allowed font-medium text-[var(--plip-ink-muted)] opacity-40';
export const actionButton = 'plip-btn plip-press-control plip-nav-hit relative';

export const problems = {
  same: '原文已是所选语言，请选择其他目标语言。',
  unknown: '无法识别原文语言。',
  unsupported: '本机翻译暂不支持这个语言组合。',
  download: '离线翻译下载失败。请检查网络后重试。',
  ai_unconfigured: '尚未连接在线服务。请先在设置中连接账号，或切换为本地离线翻译。',
  hy_mt_not_ready: '离线高精度翻译还没下载，请先下载（约 1.35 GB）或换一种翻译方式。',
  engine: '翻译中断。已翻译的段落会保留，可以重试。',
} as const;

export const wholeBookStatus = {
  running: '正在翻译整本书…',
  paused: '整本翻译已暂停',
  completed: '整本翻译已完成',
  error: '整本翻译已中断',
} as const;

export const studyProblems = {
  ai_unconfigured: '尚未连接在线 AI 服务，难词、关键词与语法解析需要连接 AI；中文拼音、英文自然拼读与逐句朗读仍可直接使用。',
  private: '私密书籍不会发送正文到在线 AI；中文拼音、英文自然拼读与本机朗读仍可直接使用。',
  offline: '当前处于离线状态，联网后将自动生成难词、关键词与语法解析。',
  engine: '精读解析中断，已缓存的段落会保留，可以重试。',
} as const;

export interface WholeBookTranslationPanelState {
  phase: keyof typeof wholeBookStatus;
  completed: number;
  total: number;
  modelName?: string;
  glossaryCount?: number;
  totalBytes?: number;
  chapterCompleted?: number;
  chapterTotal?: number;
  waiting?: 'offline' | 'background';
}

export function statusDotClass(status: 'generating' | 'saved'): string {
  return status === 'generating'
    ? 'bg-[var(--plip-accent)] animate-pulse'
    : 'bg-[var(--plip-success)]';
}
