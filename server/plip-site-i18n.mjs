// Internationalization for the Plip public landing page (zh-CN, zh-TW, en, ja).

export const SITE_LANGUAGE_COOKIE = 'plip_site_lang';
export const DEFAULT_SITE_LOCALE = 'zh-CN';

export const SITE_LOCALES = [
  { code: 'zh-CN', label: '简体中文', hreflang: 'zh-Hans' },
  { code: 'zh-TW', label: '繁體中文', hreflang: 'zh-Hant' },
  { code: 'en', label: 'English', hreflang: 'en' },
  { code: 'ja', label: '日本語', hreflang: 'ja' },
];

const SITE_LOCALE_CODES = new Set(SITE_LOCALES.map(item => item.code));

export function normalizeSiteLocale(tag) {
  if (typeof tag !== 'string') return null;
  const trimmed = tag.trim();
  if (!trimmed) return null;
  if (SITE_LOCALE_CODES.has(trimmed)) return trimmed;
  try {
    const locale = new Intl.Locale(trimmed);
    if (locale.language === 'zh') {
      return locale.maximize().script === 'Hant' ? 'zh-TW' : 'zh-CN';
    }
    if (locale.language === 'ja') return 'ja';
    if (locale.language === 'en') return 'en';
  } catch {
    // Ignore malformed language tags.
  }
  return null;
}

export function localeFromAcceptLanguage(header) {
  if (typeof header !== 'string' || !header.trim()) return DEFAULT_SITE_LOCALE;
  const entries = header
    .split(',')
    .map((part, order) => {
      const [rawTag, ...params] = part.trim().split(';');
      let q = 1;
      for (const param of params) {
        const match = /^q=([0-9.]+)$/i.exec(param.trim());
        if (match) {
          const value = Number(match[1]);
          if (Number.isFinite(value)) q = value;
        }
      }
      return { tag: rawTag.trim(), q, order };
    })
    .filter(item => item.tag && item.tag !== '*' && item.q > 0)
    .sort((a, b) => (b.q - a.q) || (a.order - b.order));

  for (const { tag } of entries) {
    const resolved = normalizeSiteLocale(tag);
    if (resolved) return resolved;
  }
  return DEFAULT_SITE_LOCALE;
}

function readCookie(cookieHeader, name) {
  if (typeof cookieHeader !== 'string') return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

export function resolveSiteLocale(req, url) {
  const queryLang = url.searchParams.get('lang');
  const explicit = queryLang ? normalizeSiteLocale(queryLang) : null;
  if (explicit) return { locale: explicit, persistCookie: true };

  const cookieLang = readCookie(req.headers.cookie, SITE_LANGUAGE_COOKIE);
  const fromCookie = cookieLang ? normalizeSiteLocale(cookieLang) : null;
  if (fromCookie) return { locale: fromCookie, persistCookie: false };

  return {
    locale: localeFromAcceptLanguage(req.headers['accept-language']),
    persistCookie: false,
  };
}

const SITE_COPY = {
  'zh-CN': {
    title: 'Plip · 阅读器',
    description: 'Plip 电子书、PDF 和漫画阅读器。',
    homeAria: 'Plip 首页',
    navAria: '主导航',
    webReader: '网页版',
    languageAria: '选择语言',
    tagline: '电子书、PDF 和漫画阅读器',
    downloadsAria: '安装包',
    downloadDmg: '下载 DMG',
    download: '下载',
    downloadAria: target => `下载 ${target}`,
    dmgTarget: 'DMG（macOS）',
    appleSilicon: ' · Apple 芯片',
    releaseEmpty: '新版本即将发布，敬请期待',
    libraryAlt: 'Plip 书架界面',
    mobileAlt: 'Plip 手机书架界面',
    previewsAria: '阅读与笔记界面',
    readHeading: '阅读',
    readBody: '按章节翻阅，调整字号和阅读主题。',
    readAlt: 'Plip 正在阅读《傲慢与偏见》第一章',
    notesHeading: '笔记',
    notesBody: '保存划线和想法，随时回到原文。',
    notesAlt: 'Plip 笔记中保存的《傲慢与偏见》摘录与想法',
  },
  'zh-TW': {
    title: 'Plip · 閱讀器',
    description: 'Plip 電子書、PDF 與漫畫閱讀器。',
    homeAria: 'Plip 首頁',
    navAria: '主導覽',
    webReader: '網頁版',
    languageAria: '選擇語言',
    tagline: '電子書、PDF 與漫畫閱讀器',
    downloadsAria: '安裝檔',
    downloadDmg: '下載 DMG',
    download: '下載',
    downloadAria: target => `下載 ${target}`,
    dmgTarget: 'DMG（macOS）',
    appleSilicon: ' · Apple 晶片',
    releaseEmpty: '新版本即將發布，敬請期待',
    libraryAlt: 'Plip 書架介面',
    mobileAlt: 'Plip 手機書架介面',
    previewsAria: '閱讀與筆記介面',
    readHeading: '閱讀',
    readBody: '按章節翻閱，調整字級與閱讀主題。',
    readAlt: 'Plip 正在閱讀《傲慢與偏見》第一章',
    notesHeading: '筆記',
    notesBody: '儲存畫線與想法，隨時回到原文。',
    notesAlt: 'Plip 筆記中儲存的《傲慢與偏見》摘錄與想法',
  },
  en: {
    title: 'Plip · Reader',
    description: 'Plip reader for ebooks, PDFs, and comics.',
    homeAria: 'Plip Home',
    navAria: 'Main navigation',
    webReader: 'Web App',
    languageAria: 'Choose language',
    tagline: 'Reader for ebooks, PDFs, and comics',
    downloadsAria: 'Installers',
    downloadDmg: 'Download DMG',
    download: 'Download',
    downloadAria: target => `Download ${target}`,
    dmgTarget: 'DMG (macOS)',
    appleSilicon: ' · Apple Silicon',
    releaseEmpty: 'New release coming soon',
    libraryAlt: 'Plip bookshelf interface',
    mobileAlt: 'Plip mobile bookshelf interface',
    previewsAria: 'Reading and notes preview',
    readHeading: 'Read',
    readBody: 'Browse by chapter and customize typography and themes.',
    readAlt: 'Plip reading Chapter 1 of Pride and Prejudice',
    notesHeading: 'Notes',
    notesBody: 'Save highlights and thoughts, and jump back to the passage anytime.',
    notesAlt: 'Excerpts and notes saved in Plip for Pride and Prejudice',
  },
  ja: {
    title: 'Plip · リーダー',
    description: '電子書籍・PDF・コミック対応のリーダーアプリ Plip。',
    homeAria: 'Plip ホーム',
    navAria: 'メインナビゲーション',
    webReader: 'Web版',
    languageAria: '言語を選択',
    tagline: '電子書籍・PDF・コミックリーダー',
    downloadsAria: 'インストーラー',
    downloadDmg: 'DMG をダウンロード',
    download: 'ダウンロード',
    downloadAria: target => `${target} をダウンロード`,
    dmgTarget: 'DMG（macOS）',
    appleSilicon: ' · Apple シリコン',
    releaseEmpty: '新しいバージョンを準備中です',
    libraryAlt: 'Plip 本棚画面',
    mobileAlt: 'Plip モバイル本棚画面',
    previewsAria: '読書とノートのプレビュー',
    readHeading: '読む',
    readBody: '章ごとに読み進め、文字サイズやテーマを自在に調整。',
    readAlt: 'Plip で『高慢と偏見』第1章を読んでいる画面',
    notesHeading: 'ノート',
    notesBody: 'ハイライトやメモを残し、いつでも原文へ戻れます。',
    notesAlt: 'Plip に保存された『高慢と偏見』の抜粋とメモ',
  },
};

export function siteCopy(locale) {
  return SITE_COPY[locale] ?? SITE_COPY[DEFAULT_SITE_LOCALE];
}
