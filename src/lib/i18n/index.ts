import { useSyncExternalStore } from 'react';
import { english, type Message } from './en';

import { japanese } from './ja';
import { traditional } from './zhTW';
import { defaultLocale, isLanguagePreference, systemLocale, type Locale, type LanguagePreference } from './languages';

export { languageOptions, type Locale, type LanguagePreference } from './languages';

const catalogs = { en: english, 'zh-TW': traditional, ja: japanese };
const storageKey = 'plip.interface-language';
const listeners = new Set<() => void>();

function readPreference(): LanguagePreference {
  try {
    const stored = window.localStorage.getItem(storageKey);
    if (isLanguagePreference(stored)) return stored;
  } catch {
    // A restricted web view can still switch languages for the current session.
  }
  return defaultLocale;
}

let preference = readPreference();

function resolveLocale(): Locale {
  if (preference !== 'system') return preference;
  if (typeof navigator === 'undefined') return defaultLocale;
  return systemLocale(navigator.languages?.length ? navigator.languages : [navigator.language]);
}

let locale = resolveLocale();

function notify() {
  locale = resolveLocale();
  for (const listener of listeners) listener();
}

if (typeof window !== 'undefined') {
  window.addEventListener('languagechange', notify);
  window.addEventListener('storage', (event) => {
    if (event.key !== storageKey && event.key !== null) return;
    preference = readPreference();
    notify();
  });
}

export function setLanguagePreference(next: LanguagePreference) {
  if (next === preference) return;
  preference = next;
  try {
    window.localStorage.setItem(storageKey, next);
  } catch {
    // Keep the selection in memory if storage is unavailable.
  }
  notify();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useLocale(): Locale {
  return useSyncExternalStore(subscribe, getLocale);
}

export function useLanguagePreference(): LanguagePreference {
  return useSyncExternalStore(subscribe, () => preference);
}

export function getLocale(): Locale {
  return locale;
}

type Values = Record<string, string | number | boolean | null | undefined>;
const englishPlural = new Intl.PluralRules('en');

export function translate(message: Message, values?: Values): string {
  const entry = locale === 'zh-CN' ? message : catalogs[locale][message];
  let template: string;
  if (typeof entry === 'string') {
    template = entry;
  } else {
    const [parameter, one, other] = entry;
    template = englishPlural.select(Number(values?.[parameter])) === 'one' ? one : other;
  }
  return values
    ? template.replace(/\{(\w+)\}/g, (match, key) => String(values[key] ?? match))
    : template;
}

// Translate known built-in labels at the display boundary. Stored IDs and user text stay intact.
export function localizeLabel(label: string): string {
  if (locale === 'zh-CN' || !Object.hasOwn(english, label)) return label;
  const entry = catalogs[locale][label as Message];
  return typeof entry === 'string' ? entry : label;
}

export function formatDate(
  date: Date | number,
  options: Intl.DateTimeFormatOptions = { dateStyle: 'short' }
): string {
  return new Intl.DateTimeFormat(locale, options).format(date);
}

export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(locale, options).format(value);
}

export function syncDocumentLanguage() {
  document.documentElement.lang = locale;
  document.title = 'Plip';
  const description = document.querySelector<HTMLMetaElement>('meta[name="description"]');
  if (description) description.content = translate('本地电子书阅读器，支持划线、听书和 AI 伴读。');
  const appTitle = document.querySelector<HTMLMetaElement>('meta[name="apple-mobile-web-app-title"]');
  if (appTitle) appTitle.content = 'Plip';
  const manifest = document.querySelector<HTMLLinkElement>('link[rel="manifest"]');
  if (manifest) manifest.setAttribute('href', locale === 'zh-CN' ? './manifest.webmanifest' : `./manifest.${locale}.webmanifest`);
}

export type { Message } from './en';
