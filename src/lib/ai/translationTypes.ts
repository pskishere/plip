/**
 * Pure translation domain types, language catalog, and deterministic pack-ID
 * helpers.
 *
 * Kept free of storage/runtime imports so `storage/db`, `media/resourceMeta`,
 * `ai/wholeBookTranslationCore`, and `ai/bookTranslation` can share them
 * without circular dependencies.
 */

export const translationLanguages = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  'zh-CN-baihua': '简体白话',
  'zh-TW-baihua': '繁體白話',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  fr: 'Français',
  es: 'Español',
  de: 'Deutsch',
} as const;

export type TranslationLanguage = keyof typeof translationLanguages;
export type TranslationEngine = 'llm' | 'hy_mt' | 'local';

export function isBaihuaTranslationLanguage(
  language: TranslationLanguage | string | null | undefined,
): language is 'zh-CN-baihua' | 'zh-TW-baihua' {
  return language === 'zh-CN-baihua' || language === 'zh-TW-baihua';
}

export function normalizeTranslationEngine(engine: unknown): TranslationEngine {
  if (engine === 'hy_mt' || engine === 'local' || engine === 'llm') return engine;
  return 'llm';
}

export const DEFAULT_TRANSLATION_PACK_ID = 'default';

const TRANSLATION_PACK_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface TranslationPackMeta {
  packId: string;
  language: TranslationLanguage;
  engine: TranslationEngine;
  model?: string;
  glossaryCount?: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Deterministic short ID for a named translation pack so devices share the
 * exact same KV key namespace across sync without async crypto.
 */
export function buildTranslationPackId(params: {
  language: TranslationLanguage;
  engine: TranslationEngine;
  model?: string;
}): string {
  const key = `${params.language}|${params.engine}|${(params.model ?? '').trim().toLowerCase()}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < key.length; i += 1) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (ch + i), 0x85ebca6b) >>> 0;
  }
  return `tp_${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

export function isValidTranslationPackId(packId: string | undefined | null): packId is string {
  return typeof packId === 'string' && TRANSLATION_PACK_ID_RE.test(packId);
}

export interface BookTranslationPreferences {
  language: TranslationLanguage;
  visible: boolean;
  showSavedTranslations?: boolean;
  activePackByLanguage?: Record<string, string>;
}

export interface DefaultTranslationPreferences {
  language: 'auto' | TranslationLanguage;
  autoShow: boolean;
  engine?: TranslationEngine;
}

export interface ChapterTranslation {
  signature: string;
  engine?: TranslationEngine;
  model?: string;
  packId?: string;
  promptVersion?: number;
  updatedAt?: number;
  paragraphs: Record<number, string>;
}

export const LLM_TRANSLATION_PROMPT_VERSION = 2;

export interface TranslationGlossaryEntry {
  source: string;
  target: string;
}

export interface BookTranslationContext {
  bookTitle?: string;
  bookAuthor?: string;
  chapterTitle?: string;
  glossary?: TranslationGlossaryEntry[];
}

export interface TranslationContextItem {
  source: string;
  translated?: string;
}

export interface TranslateBatchOptions {
  contextBefore?: TranslationContextItem[];
  chapterTitle?: string;
  signal?: AbortSignal;
}
