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

function isStudyLanguage(value: unknown): value is StudyLanguage {
  return typeof value === 'string' && Object.hasOwn(studyLanguages, value);
}

const languageAliases: Record<string, StudyLanguage> = {
  eng: 'en', jpn: 'ja', kor: 'ko', fra: 'fr', fre: 'fr', deu: 'de', ger: 'de', spa: 'es',
  ita: 'it', por: 'pt', nld: 'nl', dut: 'nl', rus: 'ru', ara: 'ar', vie: 'vi',
  zho: 'zh-CN', chi: 'zh-CN', zh: 'zh-CN',
};

export function suggestStudyLanguage(sample: string, hint?: unknown): StudyLanguage {
  const raw = Array.isArray(hint) ? hint[0] : hint;
  const tag = typeof raw === 'string' ? raw.trim().replaceAll('_', '-').toLowerCase() : '';
  const primary = tag.split('-')[0];
  const suggested = /^zh-(?:hant|tw|hk|mo)(?:-|$)/.test(tag) ? 'zh-TW'
    : isStudyLanguage(primary) ? primary
    : Object.hasOwn(languageAliases, primary) ? languageAliases[primary] : undefined;
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(sample)) return 'ja';
  if (/\p{Script=Hangul}/u.test(sample)) return 'ko';
  if (/\p{Script=Arabic}/u.test(sample)) return 'ar';
  if (/\p{Script=Cyrillic}/u.test(sample)) return 'ru';
  if (/\p{Script=Han}/u.test(sample)) {
    return suggested === 'ja' || suggested === 'zh-TW' ? suggested : 'zh-CN';
  }
  if (/\p{Script=Latin}/u.test(sample) && suggested && ['zh-CN', 'zh-TW', 'ja', 'ko', 'ru', 'ar'].includes(suggested)) {
    return 'en';
  }
  return suggested ?? 'en';
}
