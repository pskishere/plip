// Language names stay in their own language so the picker is usable in every locale.
export const languageOptions = [
  { value: 'zh-CN', label: '简体中文', lang: 'zh-CN' },
  { value: 'zh-TW', label: '繁體中文', lang: 'zh-TW' },
  { value: 'en', label: 'English', lang: 'en' },
  { value: 'ja', label: '日本語', lang: 'ja' },
] as const;

export type Locale = typeof languageOptions[number]['value'];
export type LanguagePreference = 'system' | Locale;
export const defaultLocale: Locale = 'zh-CN';

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === 'system' || languageOptions.some(option => option.value === value);
}

export function systemLocale(languages: readonly string[]): Locale {
  for (const tag of languages) {
    try {
      const locale = new Intl.Locale(tag);
      if (locale.language === 'zh') return locale.maximize().script === 'Hant' ? 'zh-TW' : 'zh-CN';
      if (locale.language === 'ja' || locale.language === 'en') return locale.language;
    } catch {
      // Skip malformed platform tags and try the next preferred language.
    }
  }
  return defaultLocale;
}
