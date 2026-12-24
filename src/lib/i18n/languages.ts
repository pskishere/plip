// Language names stay in their own language so the picker is usable in every locale.
export const languageOptions = [
  { value: 'zh-CN', label: '简体中文', lang: 'zh-CN' },
  { value: 'zh-TW', label: '繁體中文', lang: 'zh-TW' },
  { value: 'en', label: 'English', lang: 'en' },
  { value: 'ja', label: '日本語', lang: 'ja' },
] as const;

export type BuiltinLocale = typeof languageOptions[number]['value'];
/** Built-in locales plus any dynamically registered language pack BCP-47 tag. */
export type Locale = BuiltinLocale | (string & {});
export type LanguagePreference = 'system' | Locale;
export const defaultLocale: BuiltinLocale = 'zh-CN';

export interface LanguageOption {
  readonly value: Locale;
  readonly label: string;
  readonly lang: string;
}

const BUILTIN_LOCALE_SET = new Set<string>(languageOptions.map((option) => option.value));
const VALID_LOCALE_TAG_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

const customLanguageOptions = new Map<string, LanguageOption>();
const optionListeners = new Set<() => void>();
let cachedOptionsSnapshot: ReadonlyArray<LanguageOption> = Object.freeze([...languageOptions]);

function rebuildOptionsSnapshot(): void {
  cachedOptionsSnapshot = Object.freeze([
    ...languageOptions,
    ...[...customLanguageOptions.values()].sort((a, b) => a.value.localeCompare(b.value)),
  ]);
  for (const listener of optionListeners) listener();
}

export function isBuiltinLocale(value: string): value is BuiltinLocale {
  return BUILTIN_LOCALE_SET.has(value);
}

export function isValidLocaleTag(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length >= 2 && trimmed.length <= 32 && VALID_LOCALE_TAG_RE.test(trimmed);
}

export function registerLanguageOption(option: LanguageOption): () => void {
  const value = option.value.trim();
  const label = option.label.trim();
  if (!isValidLocaleTag(value) || isBuiltinLocale(value)) {
    throw new Error(`Invalid or built-in locale tag: ${value}`);
  }
  if (!label) {
    throw new Error(`Language pack "${value}" is missing a display label`);
  }
  const normalized: LanguageOption = Object.freeze({
    value,
    label,
    lang: option.lang?.trim() || value,
  });
  customLanguageOptions.set(value, normalized);
  rebuildOptionsSnapshot();
  return () => {
    if (customLanguageOptions.get(value) === normalized) {
      customLanguageOptions.delete(value);
      rebuildOptionsSnapshot();
    }
  };
}

export function getLanguageOptions(): ReadonlyArray<LanguageOption> {
  return cachedOptionsSnapshot;
}

export function subscribeLanguageOptions(listener: () => void): () => void {
  optionListeners.add(listener);
  return () => {
    optionListeners.delete(listener);
  };
}

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  if (value === 'system') return true;
  if (typeof value !== 'string') return false;
  return cachedOptionsSnapshot.some((option) => option.value === value);
}

export function systemLocale(languages: readonly string[]): Locale {
  for (const tag of languages) {
    try {
      const parsed = new Intl.Locale(tag);
      const exactCustom = [...customLanguageOptions.keys()].find(
        (code) => code.toLowerCase() === tag.trim().toLowerCase(),
      );
      if (exactCustom) return exactCustom;
      if (parsed.language === 'zh') return parsed.maximize().script === 'Hant' ? 'zh-TW' : 'zh-CN';
      if (parsed.language === 'ja' || parsed.language === 'en') return parsed.language;
      const baseCustom = [...customLanguageOptions.keys()].find((code) => {
        try {
          return new Intl.Locale(code).language === parsed.language;
        } catch {
          return code.toLowerCase().split('-')[0] === parsed.language;
        }
      });
      if (baseCustom) return baseCustom;
    } catch {
      // Skip malformed platform tags and try the next preferred language.
    }
  }
  return defaultLocale;
}
