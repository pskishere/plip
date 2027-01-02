import { useSyncExternalStore } from 'react';
import type { Message } from './en';
import {
  defaultLocale,
  getLanguageOptions,
  isBuiltinLocale,
  isLanguagePreference,
  isValidLocaleTag,
  registerLanguageOption,
  subscribeLanguageOptions,
  systemLocale,
  type BuiltinLocale,
  type LanguageOption,
  type LanguagePreference,
  type Locale,
} from './languages';

export {
  getLanguageOptions,
  languageOptions,
  type BuiltinLocale,
  type LanguageOption,
  type LanguagePreference,
  type Locale,
} from './languages';

export type CountedMessage = readonly [parameter: string, one: string, other: string];
type BuiltinCatalog = Record<Message, string | CountedMessage>;
type PartialCatalog = Readonly<Record<string, string | CountedMessage>>;
type Values = Record<string, string | number | boolean | null | undefined>;

export interface LanguagePackRegistration {
  /** BCP-47 locale tag (e.g. `'ko'`, `'fr'`, `'de'`). Built-in locales cannot be overridden. */
  readonly locale: string;
  /** Autonym shown in the language selector (e.g. `'한국어'`, `'Français'`). */
  readonly label: string;
  /** Built-in fallback locale used when a key is not translated by this pack (default `'en'`). */
  readonly fallbackLocale?: BuiltinLocale;
  /** Lazy or sync loader returning a partial message catalog. */
  readonly load: () => PartialCatalog | Promise<PartialCatalog>;
}

export type PluginTranslationCatalog = Readonly<Record<string, string | CountedMessage>>;
/** Map of locale tag (`'en'`, `'ja'`, `'zh-TW'`, `'zh-CN'`, ...) -> source string -> translation. */
export type PluginTranslationBundle = Readonly<Record<string, PluginTranslationCatalog>>;

interface RegisteredLanguagePack {
  readonly locale: string;
  readonly fallbackLocale: BuiltinLocale;
  readonly load: () => PartialCatalog | Promise<PartialCatalog>;
  readonly unregisterOption: () => void;
}

const builtinCatalogs: Partial<Record<Exclude<BuiltinLocale, 'zh-CN'>, BuiltinCatalog>> = {};
const customCatalogs = new Map<string, PartialCatalog>();
const customLanguagePacks = new Map<string, RegisteredLanguagePack>();
const catalogLoads = new Map<string, Promise<void>>();
const pluginTranslations = new Map<string, PluginTranslationBundle>();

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

let preference: LanguagePreference = readPreference();

function resolveLocale(): Locale {
  if (preference !== 'system') {
    return isLanguagePreference(preference) ? preference : defaultLocale;
  }
  if (typeof navigator === 'undefined') return defaultLocale;
  return systemLocale(navigator.languages?.length ? navigator.languages : [navigator.language]);
}

let locale: Locale = resolveLocale();

function notify() {
  for (const listener of listeners) listener();
}

function loadBuiltinCatalog(target: BuiltinLocale): Promise<void> {
  if (target === 'zh-CN' || builtinCatalogs[target]) return Promise.resolve();
  const existing = catalogLoads.get(target);
  if (existing) return existing;
  const load = (
    target === 'en'
      ? import('./en').then((m) => { builtinCatalogs.en = m.english; })
      : target === 'zh-TW'
      ? import('./zhTW').then((m) => { builtinCatalogs['zh-TW'] = m.traditional; })
      : import('./ja').then((m) => { builtinCatalogs.ja = m.japanese; })
  ).catch((error) => {
    catalogLoads.delete(target);
    throw error;
  });
  catalogLoads.set(target, load);
  return load;
}

function loadCatalog(target: Locale): Promise<void> {
  if (target === 'zh-CN') return Promise.resolve();
  if (isBuiltinLocale(target)) return loadBuiltinCatalog(target);

  const pack = customLanguagePacks.get(target);
  if (!pack) return Promise.resolve();
  if (customCatalogs.has(target)) {
    return loadBuiltinCatalog(pack.fallbackLocale);
  }
  const existing = catalogLoads.get(target);
  if (existing) return existing;

  const load = Promise.all([
    Promise.resolve().then(() => pack.load()),
    loadBuiltinCatalog(pack.fallbackLocale),
  ])
    .then(([loadedCatalog]) => {
      if (customLanguagePacks.get(target) === pack) {
        customCatalogs.set(target, loadedCatalog && typeof loadedCatalog === 'object' ? loadedCatalog : {});
      }
    })
    .catch((error) => {
      catalogLoads.delete(target);
      throw error;
    });
  catalogLoads.set(target, load);
  return load;
}

function getBuiltinCatalog(target: BuiltinLocale): BuiltinCatalog | undefined {
  return target === 'zh-CN' ? undefined : builtinCatalogs[target];
}

export function isLocaleLoaded(target: Locale = resolveLocale()): boolean {
  if (target === 'zh-CN') return true;
  if (isBuiltinLocale(target)) return Boolean(getBuiltinCatalog(target));
  const pack = customLanguagePacks.get(target);
  if (!pack) return true;
  return customCatalogs.has(target) && isLocaleLoaded(pack.fallbackLocale);
}

export function ensureLocaleLoaded(target: Locale = resolveLocale()): Promise<void> {
  return loadCatalog(target).then(() => {
    const current = resolveLocale();
    if (current === target && locale !== current) {
      locale = current;
      notify();
    }
  });
}

function syncLocale() {
  const next = resolveLocale();
  if (isLocaleLoaded(next)) {
    locale = next;
    notify();
    return;
  }
  void loadCatalog(next).then(() => {
    if (resolveLocale() !== next) return;
    locale = next;
    notify();
  }).catch(() => {
    if (resolveLocale() !== next) return;
    locale = next;
    notify();
  });
}

/**
 * Register a pluggable host interface language pack (e.g. Korean, French, German).
 * Built-in locales (`zh-CN`, `zh-TW`, `en`, `ja`) cannot be overwritten. Missing keys
 * safely fall back to `fallbackLocale` (default `'en'`) and finally `'zh-CN'`.
 */
export function registerLanguagePack(pack: LanguagePackRegistration): () => void {
  const tag = pack.locale.trim();
  if (!isValidLocaleTag(tag)) {
    throw new Error(`Invalid locale tag: ${tag}`);
  }
  if (isBuiltinLocale(tag)) {
    throw new Error(`Built-in locale "${tag}" cannot be overridden by a language pack`);
  }
  const fallbackLocale: BuiltinLocale =
    pack.fallbackLocale && isBuiltinLocale(pack.fallbackLocale) ? pack.fallbackLocale : 'en';

  const existing = customLanguagePacks.get(tag);
  if (existing) {
    existing.unregisterOption();
    customLanguagePacks.delete(tag);
    customCatalogs.delete(tag);
    catalogLoads.delete(tag);
  }

  const unregisterOption = registerLanguageOption({
    value: tag,
    label: pack.label,
    lang: tag,
  });
  const entry: RegisteredLanguagePack = {
    locale: tag,
    fallbackLocale,
    load: pack.load,
    unregisterOption,
  };
  customLanguagePacks.set(tag, entry);

  // If the user previously saved this custom locale in localStorage, restore it once registered.
  try {
    if (typeof window !== 'undefined' && window.localStorage.getItem(storageKey) === tag) {
      preference = tag;
    }
  } catch {
    // Ignore restricted storage.
  }
  syncLocale();

  return () => {
    if (customLanguagePacks.get(tag) !== entry) return;
    customLanguagePacks.delete(tag);
    customCatalogs.delete(tag);
    catalogLoads.delete(tag);
    unregisterOption();
    if (preference === tag) {
      preference = defaultLocale;
    }
    syncLocale();
  };
}

/**
 * Register a plugin-scoped translation bundle isolated under `pluginId`.
 * Plugin bundles never overwrite host translations and are automatically removed on dispose.
 */
export function registerPluginTranslations(
  pluginId: string,
  bundle: PluginTranslationBundle,
): () => void {
  if (!pluginId.trim()) {
    throw new Error('Plugin translations require a non-empty pluginId');
  }
  pluginTranslations.set(pluginId, bundle);
  notify();
  return () => {
    if (pluginTranslations.get(pluginId) === bundle) {
      pluginTranslations.delete(pluginId);
      notify();
    }
  };
}

if (typeof window !== 'undefined') {
  if (locale !== 'zh-CN') {
    void loadCatalog(locale).then(notify).catch(() => {});
  }
  window.addEventListener('languagechange', syncLocale);
  window.addEventListener('storage', (event) => {
    if (event.key !== storageKey && event.key !== null) return;
    preference = readPreference();
    syncLocale();
  });
}

export function setLanguagePreference(next: LanguagePreference) {
  if (next === preference) return;
  if (!isLanguagePreference(next)) return;
  preference = next;
  try {
    window.localStorage.setItem(storageKey, next);
  } catch {
    // Keep the selection in memory if storage is unavailable.
  }
  syncLocale();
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

export function useLanguageOptions(): ReadonlyArray<LanguageOption> {
  return useSyncExternalStore(subscribeLanguageOptions, getLanguageOptions);
}

export function getLocale(): Locale {
  return locale;
}

const pluralRulesCache = new Map<string, Intl.PluralRules>();

function selectPluralCategory(targetLocale: string, count: number): Intl.LDMLPluralRule {
  let rules = pluralRulesCache.get(targetLocale);
  if (!rules) {
    try {
      rules = new Intl.PluralRules(targetLocale);
    } catch {
      rules = new Intl.PluralRules('en');
    }
    pluralRulesCache.set(targetLocale, rules);
  }
  return rules.select(count);
}

function formatEntry(
  entry: string | CountedMessage,
  targetLocale: string,
  values?: Values,
): string {
  let template: string;
  if (typeof entry === 'string') {
    template = entry;
  } else {
    const [parameter, one, other] = entry;
    template = selectPluralCategory(targetLocale, Number(values?.[parameter])) === 'one' ? one : other;
  }
  return values
    ? template.replace(/\{(\w+)\}/g, (match, key) => String(values[key] ?? match))
    : template;
}

function lookupHostCatalogEntry(key: string, targetLocale: Locale): string | CountedMessage | undefined {
  if (targetLocale === 'zh-CN') return undefined;
  if (isBuiltinLocale(targetLocale)) {
    const catalog = getBuiltinCatalog(targetLocale);
    return catalog && Object.hasOwn(catalog, key) ? catalog[key as Message] : undefined;
  }
  const custom = customCatalogs.get(targetLocale);
  if (custom && Object.hasOwn(custom, key)) {
    return custom[key];
  }
  const pack = customLanguagePacks.get(targetLocale);
  if (pack && pack.fallbackLocale !== 'zh-CN') {
    const fallback = getBuiltinCatalog(pack.fallbackLocale);
    if (fallback && Object.hasOwn(fallback, key)) {
      return fallback[key as Message];
    }
  }
  return undefined;
}

function lookupPluginBundleEntry(
  bundle: PluginTranslationBundle | undefined,
  key: string,
  targetLocale: Locale,
): string | CountedMessage | undefined {
  if (!bundle) return undefined;
  const direct = bundle[targetLocale];
  if (direct && Object.hasOwn(direct, key)) return direct[key];

  const base = targetLocale.split('-')[0];
  if (base && base !== targetLocale) {
    const byBase = bundle[base];
    if (byBase && Object.hasOwn(byBase, key)) return byBase[key];
  }

  if (targetLocale !== 'zh-CN') {
    const pack = customLanguagePacks.get(targetLocale);
    if (pack && pack.fallbackLocale !== 'zh-CN') {
      const packFallback = bundle[pack.fallbackLocale];
      if (packFallback && Object.hasOwn(packFallback, key)) return packFallback[key];
    }
    if (!isBuiltinLocale(targetLocale) && bundle.en && Object.hasOwn(bundle.en, key)) {
      return bundle.en[key];
    }
  }
  return undefined;
}

export function translate(message: Message, values?: Values): string {
  const entry = lookupHostCatalogEntry(message, locale) ?? message;
  return formatEntry(entry, locale, values);
}

/**
 * Translate a string inside a plugin's isolated i18n namespace, falling back to the
 * host catalog for shared UI phrases (`取消`, `保存`, `删除`, …) and finally the source string.
 */
export function translatePlugin(
  pluginId: string,
  message: string,
  values?: Values,
  fallbackBundle?: PluginTranslationBundle,
): string {
  const bundle = pluginTranslations.get(pluginId) ?? fallbackBundle;
  const entry =
    lookupPluginBundleEntry(bundle, message, locale)
    ?? lookupHostCatalogEntry(message, locale)
    ?? message;
  return formatEntry(entry, locale, values);
}

/** Localize a dynamic label within a plugin namespace, falling back to host labels. */
export function localizePluginLabel(
  pluginId: string,
  label: string,
  fallbackBundle?: PluginTranslationBundle,
): string {
  if (locale === 'zh-CN') return label;
  const bundle = pluginTranslations.get(pluginId) ?? fallbackBundle;
  const entry = lookupPluginBundleEntry(bundle, label, locale) ?? lookupHostCatalogEntry(label, locale);
  return typeof entry === 'string' ? entry : label;
}

// Translate known built-in labels at the display boundary. Stored IDs and user text stay intact.
export function localizeLabel(label: string): string {
  if (locale === 'zh-CN') return label;
  const entry = lookupHostCatalogEntry(label, locale);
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
  if (manifest) {
    const manifestLocale = isBuiltinLocale(locale) ? locale : 'en';
    manifest.setAttribute('href', manifestLocale === 'zh-CN' ? './manifest.webmanifest' : `./manifest.${manifestLocale}.webmanifest`);
  }
}

export type { Message } from './en';
