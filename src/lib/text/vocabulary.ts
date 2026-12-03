const STORAGE_PREFIX = 'plip-reader-vocabulary:';
const LANGUAGE_PREFIX = 'plip-reader-study-language:';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const REVIEW_DAYS = [1, 3, 7, 14, 30];

// Names are shown in their own languages so the selector is usable in every UI locale.
export const studyLanguages = {
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  fr: 'Français',
  de: 'Deutsch',
  es: 'Español',
  it: 'Italiano',
  pt: 'Português',
  nl: 'Nederlands',
  ru: 'Русский',
  ar: 'العربية',
  vi: 'Tiếng Việt',
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
} as const;

export type StudyLanguage = keyof typeof studyLanguages;

export function isStudyLanguage(value: unknown): value is StudyLanguage {
  return typeof value === 'string' && Object.hasOwn(studyLanguages, value);
}

const languageAliases: Record<string, StudyLanguage> = {
  eng: 'en', jpn: 'ja', kor: 'ko', fra: 'fr', fre: 'fr', deu: 'de', ger: 'de', spa: 'es',
  ita: 'it', por: 'pt', nld: 'nl', dut: 'nl', rus: 'ru', ara: 'ar', vie: 'vi',
  zho: 'zh-CN', chi: 'zh-CN', zh: 'zh-CN',
};

export function suggestStudyLanguage(sample: string, hint?: string): StudyLanguage {
  const tag = hint?.trim().replaceAll('_', '-') ?? '';
  if (/^zh-(?:hant|tw|hk|mo)(?:-|$)/i.test(tag)) return 'zh-TW';
  const primary = tag.split('-')[0].toLowerCase();
  if (isStudyLanguage(primary)) return primary;
  if (Object.hasOwn(languageAliases, primary)) return languageAliases[primary];
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(sample)) return 'ja';
  if (/\p{Script=Hangul}/u.test(sample)) return 'ko';
  if (/\p{Script=Arabic}/u.test(sample)) return 'ar';
  if (/\p{Script=Cyrillic}/u.test(sample)) return 'ru';
  if (/\p{Script=Han}/u.test(sample)) return 'zh-CN';
  return 'en';
}

export interface VocabularySource {
  sentence?: string;
  language?: StudyLanguage;
  location?: { chapterIndex: number; blockIndex: number };
}

export interface VocabularyCard extends VocabularySource {
  term: string;
  meaning: string;
  dueAt: number;
  reviews: number;
}

export function studyTerm(text: string): string | null {
  const compact = text.trim().replace(/\s+/gu, ' ');
  if (compact.length > 160) return null;
  const term = compact.replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, '');
  return /\p{L}/u.test(term) ? term : null;
}

export function vocabularyKey(term: string, language?: StudyLanguage): string {
  return term.trim().replace(/\s+/gu, ' ').replace(/[‘’]/gu, "'").normalize('NFC').toLocaleLowerCase(language);
}

export function cardLanguage(card: VocabularyCard): StudyLanguage {
  return card.language ?? 'en';
}

export function vocabularyCardKey(card: Pick<VocabularyCard, 'term' | 'language'>): string {
  const language = card.language ?? 'en';
  return language + ':' + vocabularyKey(card.term, language);
}

export function maskVocabularyTerm(sentence: string, term: string): string | undefined {
  const escaped = vocabularyKey(term)
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/'/g, "['‘’]")
    .replace(/ /g, '\\s+');
  if (!escaped) return;
  const original = sentence.normalize('NFC');
  const continuous = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(term);
  const masked = continuous
    ? original.replace(new RegExp(escaped, 'giu'), '_____')
    : original.replace(new RegExp(`(^|[^\\p{L}\\p{M}])${escaped}(?![\\p{L}\\p{M}])`, 'giu'), '$1_____');
  return masked === original || masked.replace(/[_\p{P}\s]/gu, '') === '' ? undefined : masked;
}

function isLocation(value: unknown): value is NonNullable<VocabularySource['location']> {
  if (!value || typeof value !== 'object') return false;
  const { chapterIndex, blockIndex } = value as NonNullable<VocabularySource['location']>;
  return Number.isInteger(chapterIndex) && chapterIndex >= 0 && Number.isInteger(blockIndex) && blockIndex >= 0;
}

function isVocabularyCard(value: unknown): value is VocabularyCard {
  if (!value || typeof value !== 'object') return false;
  const card = value as VocabularyCard;
  return typeof card.term === 'string' && !!studyTerm(card.term) && typeof card.meaning === 'string'
    && (card.sentence === undefined || typeof card.sentence === 'string')
    && (card.language === undefined || isStudyLanguage(card.language))
    && (card.location === undefined || isLocation(card.location))
    && Number.isFinite(card.dueAt) && Number.isInteger(card.reviews) && card.reviews >= 0;
}

export function readStudyLanguage(bookId: string): StudyLanguage | undefined {
  try {
    const value = localStorage.getItem(LANGUAGE_PREFIX + bookId);
    return isStudyLanguage(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function saveStudyLanguage(bookId: string, language: StudyLanguage): void {
  try {
    localStorage.setItem(LANGUAGE_PREFIX + bookId, language);
  } catch {
    // The current drawer can still use the selected language.
  }
}

export function readVocabulary(bookId: string): VocabularyCard[] {
  try {
    const values: unknown = JSON.parse(localStorage.getItem(STORAGE_PREFIX + bookId) ?? '[]');
    return Array.isArray(values) ? values.filter(isVocabularyCard) : [];
  } catch {
    return [];
  }
}

export function updateVocabulary(bookId: string, update: (cards: VocabularyCard[]) => VocabularyCard[]): VocabularyCard[] {
  const next = update(readVocabulary(bookId));
  const key = STORAGE_PREFIX + bookId;
  if (next.length) localStorage.setItem(key, JSON.stringify(next));
  else localStorage.removeItem(key);
  return next;
}

export function gradeVocabularyCard(card: VocabularyCard, remembered: boolean, now = Date.now()): VocabularyCard {
  const reviews = remembered ? Math.min(card.reviews + 1, REVIEW_DAYS.length) : 0;
  const interval = remembered ? REVIEW_DAYS[reviews - 1] * DAY : 10 * MINUTE;
  return { ...card, reviews, dueAt: now + interval };
}
