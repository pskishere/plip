// Internationalization for the Plip public landing page (zh-CN, zh-TW, en, ja).

export const SITE_LANGUAGE_COOKIE = 'plip_site_lang';
const DEFAULT_SITE_LOCALE = 'zh-CN';

export const SITE_LOCALES = [
  { code: 'zh-CN', label: '简体中文', hreflang: 'zh-Hans', ogLocale: 'zh_CN' },
  { code: 'zh-TW', label: '繁體中文', hreflang: 'zh-Hant', ogLocale: 'zh_TW' },
  { code: 'en', label: 'English', hreflang: 'en', ogLocale: 'en_US' },
  { code: 'ja', label: '日本語', hreflang: 'ja', ogLocale: 'ja_JP' },
];

const SITE_LOCALE_CODES = new Set(SITE_LOCALES.map(item => item.code));

function normalizeSiteLocale(tag) {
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

function localeFromAcceptLanguage(header) {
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
      try {
        return decodeURIComponent(part.slice(idx + 1).trim());
      } catch {
        return null;
      }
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
    title: 'Plip · 本地优先的电子书、PDF 与漫画阅读器',
    description: '免费、本地优先、无需账号的电子书、PDF、漫画与影音阅读器。支持离线与 AI 对照翻译、PDF OCR、划线笔记、离线听书、AI 问书、.plipx 插件与 WebDAV 同步。',
    keywords: '本地优先阅读器, EPUB 阅读器, PDF OCR 阅读器, 漫画阅读器, 离线翻译, 双语对照阅读, 墨水屏阅读器, WebDAV 同步, Ollama AI 问书, .plipx 插件',
    privacyPolicy: '隐私政策',
    homeAria: 'Plip 首页',
    navAria: '主导航',
    webReader: '网页版',
    plugins: '插件',
    pluginDocs: '开发文档',
    pluginDocsAria: '插件开发文档',
    pluginsSectionHeading: '插件与内容源',
    pluginsSectionLead: '按需开关内置功能，并通过开放沙箱 .plipx 插件源扩展书源、视频源、词典与笔记导出。',
    browsePlugins: '浏览插件',
    pluginSources: [
      {
        id: 'official',
        href: '/plugins/#source-official',
        title: '官方插件源',
        sourceLabel: 'plip.ycheung.cn/plugins',
        items: [
          {
            id: 'plip.ai',
            icon: 'ai',
            name: 'AI 助手',
            tag: '内置模块',
            desc: '单书伴读、全书库问答与联网检索。',
          },
          {
            id: 'plip.notes',
            icon: 'notes',
            name: '笔记中心',
            tag: '内置模块',
            desc: '多色划线、想法卡片与 Markdown 导出。',
          },
        ],
      },
      {
        id: 'community',
        href: '/plugins/#source-community',
        title: '社区插件源',
        sourceLabel: 'github:pskishere/plip-community-plugins',
        items: [
          {
            id: 'plip.youtube',
            icon: 'youtube',
            name: 'YouTube 视频源',
            tag: '视频源',
            desc: '导入 YouTube 视频、播放列表、关注频道与字幕。',
          },
          {
            id: 'plip.zlib',
            icon: 'zlib',
            name: 'zlib 书源',
            tag: '书源',
            desc: '搜索并导入 Z-Library 电子书。',
          },
        ],
      },
    ],
    languageAria: '选择语言',
    tagline: '电子书、PDF 和漫画阅读器',
    downloadsAria: '安装包',
    downloadDmg: '下载 DMG',
    download: '下载',
    downloadAria: target => `下载 ${target}`,
    appleBetaLabel: 'Apple Beta',
    appleBetaDetail: 'iOS · TestFlight',
    appleBetaAria: '加入 Apple Beta（iOS TestFlight 测试版）',
    dmgTarget: 'DMG（macOS）',
    appleSilicon: ' · Apple 芯片',
    platformLabels: { android_eink: 'Android 墨水屏' },
    releaseEmpty: '新版本即将发布，敬请期待',
    librarySrc: '/plip-library.webp',
    mobileSrc: '/plip-library-mobile.webp',
    libraryAlt: 'Plip 书架界面',
    mobileAlt: 'Plip 手机书架界面',
    previewsAria: '核心功能界面预览',
    previewsEyebrow: '界面一览',
    previewsHeading: '为专注阅读与精读而设计',
    previewsLead: '从沉浸排版、对照翻译到笔记沉淀、AI 问书与插件扩展，一切有序收纳在同一工作流中。',
    readHeading: '阅读',
    readBody: '沉浸排版与纸张质感，支持分页、双页与滚动切换，兼容 EPUB、原版 PDF 与漫画。',
    readAlt: 'Plip 沉浸阅读界面，展示纸张质感与排版设置',
    notesHeading: '笔记与想法',
    notesBody: '多色划线与想法卡片集中管理，支持全文筛选、原文直达与 Markdown 导出。',
    notesAlt: 'Plip 笔记与多色划线管理界面',
    previews: [
      {
        src: '/plip-reading.webp',
        title: '阅读',
        body: '沉浸排版与纸张质感，支持分页、双页与滚动切换，兼容 EPUB、原版 PDF 与漫画。',
        alt: 'Plip 沉浸阅读界面，展示纸张质感与排版设置',
      },
      {
        src: '/plip-translation.webp',
        title: '翻译与精读',
        body: '离线与 AI 实时对照翻译、古文译白话与整书翻译，配合查词、词汇标注与语法解析深入精读。',
        alt: 'Plip 双语对照翻译与精读界面',
      },
      {
        src: '/plip-notes.webp',
        title: '笔记与想法',
        body: '多色划线与想法卡片集中管理，支持全文筛选、原文直达与 Markdown 导出。',
        alt: 'Plip 笔记与多色划线管理界面',
      },
      {
        src: '/plip-ai.webp',
        title: 'AI 问书与知识库',
        body: '结合当前章节与全书库语义检索回答问题，每条回答附带原著依据与一键跳转。',
        alt: 'Plip AI 问书与书库问答界面',
      },
      {
        src: '/plip-plugins.webp',
        title: '模块化插件',
        body: '内置 AI 与笔记可按需开关，支持安装 .plipx 扩展书源、视频源、词典与笔记导出。',
        alt: 'Plip 模块化插件管理界面',
      },
      {
        src: '/plip-sync.webp',
        title: '本地优先与多端同步',
        body: '书库默认存放在本机，支持自有 WebDAV 云盘多端同步、本地整库备份与生词本复习。',
        alt: 'Plip 本地存储、WebDAV 云盘同步与备份设置界面',
      },
    ],
    capabilitiesHeading: '功能一览',
    capabilitiesLead: '本地优先，无需账号即可开始阅读。',
    capabilities: [
      {
        title: '格式与书库',
        body: '支持 EPUB、PDF、MOBI、AZW3、FB2、DjVu、TXT、Markdown、DOCX、RTF、ODT、CBZ/CBR 漫画、本地音视频与网页文章抽取。提供书架分组与全文检索，客户端另支持 Wi-Fi 传书与私密书架。',
      },
      {
        title: '排版与 PDF',
        body: '单页、双页与滚动模式自由切换，内置纸感纹理、自定义字体与简繁转换。PDF 支持原版切边、重排与扫描件 OCR（Apple 设备支持本地离线 OCR，全平台支持视觉模型 OCR）。',
      },
      {
        title: '翻译与精读',
        body: '覆盖 10 种目标语言并支持古文译白话，可选轻量离线引擎、客户端高精度本地模型或 AI 翻译及整书导出。配合离线拼音与英语自然拼读拆解、划词查词、生词本间隔复习与语法精读。',
      },
      {
        title: '听书与影音',
        body: '支持在线神经语音与客户端离线本地音色朗读（含音色克隆与离线听书包），同步高亮跟随并可边听边译。音视频支持交互字幕、画中画、AB 复读与桌面端本地语音转写。',
      },
      {
        title: 'AI 与知识库',
        body: '支持单书伴读与跨书库问答，输出原著引用及 Markdown / Mermaid 图表，客户端具备本地混合检索（FTS5 + 向量）。可自由接入主流模型 API 或本地 Ollama，私密书架默认完全隔离。',
      },
      {
        title: '插件与同步',
        body: '采用开放沙箱 .plipx 插件规范，扩展书源、视频源、词典与笔记导出。书库本地优先存储，可选自有 WebDAV 云盘同步与局域网加速，覆盖 macOS、Windows、Linux、iOS、Android、Android 墨水屏与网页版（PWA）。',
      },
    ],
    faqHeading: '常见问题',
    faqLead: '关于本地存储、格式兼容、翻译、同步与插件的常见说明。',
    faqs: [
      {
        question: 'Plip 需要注册账号吗？书籍会上传到官方服务器吗？',
        answer: '不需要账号即可开始阅读。Plip 采用本地优先架构，你导入的电子书、阅读进度、划线笔记、译文与 AI 对话默认仅保存在本机，不会自动上传到 Plip 服务器，也支持随时导出本地整库 ZIP 备份。',
      },
      {
        question: '支持哪些阅读格式？扫描版 PDF 能做 OCR 吗？',
        answer: '支持 EPUB、PDF、MOBI/AZW3、FB2、DjVu、TXT、Markdown、DOCX/RTF/ODT、CBZ/CBR 漫画、本地音视频与网页文章抽取。原版 PDF 支持自动切边、重排与扫描件 OCR——macOS 与 iOS 支持离线 Apple Vision OCR，全平台支持视觉模型 OCR。',
      },
      {
        question: '离线翻译、AI 翻译和语言精读如何工作？',
        answer: '覆盖 10 种目标语言并支持古文译白话，可切换行间或双语对照阅读。引擎可选轻量离线翻译（Bergamot）、客户端高精度本地模型（llama.cpp）、桌面端加密实时翻译卸载或自配 AI 模型，并可导出整书双语 EPUB；同时内置离线拼音与英语自然拼读拆解、词典查词、语法解析与生词本间隔复习。',
      },
      {
        question: 'WebDAV 云同步与私密书架如何保障隐私？',
        answer: '云同步完全可选，仅将数据写入你自己配置的 WebDAV 云盘目录，Plip 服务器不保存书库内容、WebDAV 凭据或 AI 对话；客户端支持直连 WebDAV 与局域网加速。放入私密书架的书籍严格隔离在本机，不会参与云同步、全书库 AI 索引或外部插件访问。',
      },
      {
        question: '.plipx 插件系统与本地 AI（如 Ollama）支持哪些能力？',
        answer: '内置 AI 与笔记模块可按需开关；第三方 .plipx 外部插件运行在隔离沙箱中并采用 Ed25519 签名校验，可扩展书源、媒体源、划词词典与笔记导出（App Store 构建默认不含外部插件加载器）。AI 问书支持主流模型 API 与本地 Ollama，客户端具备本地 FTS5 与向量混合检索。',
      },
      {
        question: 'Plip 支持哪些平台与设备？',
        answer: '覆盖 macOS（Apple 芯片）、Windows、Linux、iOS（TestFlight 测试版）、Android（APK）、Android 墨水屏轻量专版以及无需安装的网页版阅读器（PWA，/app/），全平台均采用免费、本地优先模式。',
      },
    ],
  },
  'zh-TW': {
    title: 'Plip · 本地優先的電子書、PDF 與漫畫閱讀器',
    description: '免費、本地優先、無需帳號的電子書、PDF、漫畫與影音閱讀器。支援離線與 AI 對照翻譯、PDF OCR、畫線筆記、離線聽書、AI 問書、.plipx 外掛與 WebDAV 同步。',
    keywords: '本地優先閱讀器, EPUB 閱讀器, PDF OCR 閱讀器, 漫畫閱讀器, 離線翻譯, 雙語對照閱讀, 墨水屏閱讀器, WebDAV 同步, Ollama AI 問書, .plipx 外掛',
    privacyPolicy: '隱私政策',
    homeAria: 'Plip 首頁',
    navAria: '主導覽',
    webReader: '網頁版',
    plugins: '外掛',
    pluginDocs: '開發文件',
    pluginDocsAria: '外掛開發文件',
    pluginsSectionHeading: '外掛與內容來源',
    pluginsSectionLead: '依需求開關內建功能，並透過開放沙盒 .plipx 外掛來源擴充書源、影音來源、詞典與筆記匯出。',
    browsePlugins: '瀏覽外掛',
    pluginSources: [
      {
        id: 'official',
        href: '/plugins/#source-official',
        title: '官方外掛來源',
        sourceLabel: 'plip.ycheung.cn/plugins',
        items: [
          {
            id: 'plip.ai',
            icon: 'ai',
            name: 'AI 助手',
            tag: '內建模組',
            desc: '單書伴讀、全書庫問答與聯網檢索。',
          },
          {
            id: 'plip.notes',
            icon: 'notes',
            name: '筆記中心',
            tag: '內建模組',
            desc: '多色畫線、想法卡片與 Markdown 匯出。',
          },
        ],
      },
      {
        id: 'community',
        href: '/plugins/#source-community',
        title: '社群外掛來源',
        sourceLabel: 'github:pskishere/plip-community-plugins',
        items: [
          {
            id: 'plip.youtube',
            icon: 'youtube',
            name: 'YouTube 影片來源',
            tag: '影音來源',
            desc: '匯入 YouTube 影片、播放清單、關注頻道與字幕。',
          },
          {
            id: 'plip.zlib',
            icon: 'zlib',
            name: 'zlib 書源',
            tag: '書源',
            desc: '搜尋並匯入 Z-Library 電子書。',
          },
        ],
      },
    ],
    languageAria: '選擇語言',
    tagline: '電子書、PDF 與漫畫閱讀器',
    downloadsAria: '安裝檔',
    downloadDmg: '下載 DMG',
    download: '下載',
    downloadAria: target => `下載 ${target}`,
    appleBetaLabel: 'Apple Beta',
    appleBetaDetail: 'iOS · TestFlight',
    appleBetaAria: '加入 Apple Beta（iOS TestFlight 測試版）',
    dmgTarget: 'DMG（macOS）',
    appleSilicon: ' · Apple 晶片',
    platformLabels: { android_eink: 'Android 墨水屏' },
    releaseEmpty: '新版本即將發布，敬請期待',
    librarySrc: '/plip-library.webp',
    mobileSrc: '/plip-library-mobile.webp',
    libraryAlt: 'Plip 書架介面',
    mobileAlt: 'Plip 手機書架介面',
    previewsAria: '核心功能介面預覽',
    previewsEyebrow: '介面一覽',
    previewsHeading: '為專注閱讀與精讀而設計',
    previewsLead: '從沉浸排版、對照翻譯到筆記沉澱、AI 問書與外掛擴充，一切有序收納在同一工作流中。',
    readHeading: '閱讀',
    readBody: '沉浸排版與紙張質感，支援分頁、雙頁與捲動切換，相容 EPUB、原版 PDF 與漫畫。',
    readAlt: 'Plip 沉浸閱讀介面，展示紙張質感與排版設定',
    notesHeading: '筆記與想法',
    notesBody: '多色畫線與想法卡片集中管理，支援全文篩選、原文直達與 Markdown 匯出。',
    notesAlt: 'Plip 筆記與多色畫線管理介面',
    previews: [
      {
        src: '/plip-reading.webp',
        title: '閱讀',
        body: '沉浸排版與紙張質感，支援分頁、雙頁與捲動切換，相容 EPUB、原版 PDF 與漫畫。',
        alt: 'Plip 沉浸閱讀介面，展示紙張質感與排版設定',
      },
      {
        src: '/plip-translation.webp',
        title: '翻譯與精讀',
        body: '離線與 AI 即時對照翻譯、古文譯白話與整書翻譯，搭配查詞、詞彙標註與語法解析深入精讀。',
        alt: 'Plip 雙語對照翻譯與精讀介面',
      },
      {
        src: '/plip-notes.webp',
        title: '筆記與想法',
        body: '多色畫線與想法卡片集中管理，支援全文篩選、原文直達與 Markdown 匯出。',
        alt: 'Plip 筆記與多色畫線管理介面',
      },
      {
        src: '/plip-ai.webp',
        title: 'AI 問書與知識庫',
        body: '結合目前章節與全書庫語意檢索回答問題，每則回答附帶原著依據與一鍵跳轉。',
        alt: 'Plip AI 問書與書庫問答介面',
      },
      {
        src: '/plip-plugins.webp',
        title: '模組化外掛',
        body: '內建 AI 與筆記可依需求開關，支援安裝 .plipx 擴充書源、影音來源、詞典與筆記匯出。',
        alt: 'Plip 模組化外掛管理介面',
      },
      {
        src: '/plip-sync.webp',
        title: '本地優先與多端同步',
        body: '書庫預設存放於本機，支援自有 WebDAV 雲端硬碟多端同步、本地整庫備份與生詞本複習。',
        alt: 'Plip 本地儲存、WebDAV 雲端同步與備份設定介面',
      },
    ],
    capabilitiesHeading: '功能一覽',
    capabilitiesLead: '本地優先，無需帳號即可開始閱讀。',
    capabilities: [
      {
        title: '格式與書庫',
        body: '支援 EPUB、PDF、MOBI、AZW3、FB2、DjVu、TXT、Markdown、DOCX、RTF、ODT、CBZ/CBR 漫畫、本地影音與網頁文章擷取。提供書架分組與全文檢索，用戶端另支援 Wi-Fi 傳書與私密書架。',
      },
      {
        title: '排版與 PDF',
        body: '單頁、雙頁與捲動模式自由切換，內建紙感紋理、自訂字體與簡繁轉換。PDF 支援原版裁邊、重排與掃描檔 OCR（Apple 裝置支援本地離線 OCR，全平台支援視覺模型 OCR）。',
      },
      {
        title: '翻譯與精讀',
        body: '涵蓋 10 種目標語言並支援古文譯白話，可選輕量離線引擎、用戶端高精度本地模型或 AI 翻譯及整書匯出。搭配離線拼音與英語自然發音拆解、劃詞查詞、生詞本間隔複習與語法精讀。',
      },
      {
        title: '聽書與影音',
        body: '支援線上神經語音與用戶端離線本地音色朗讀（含音色克隆與離線聽書包），同步高亮跟隨並可邊聽邊譯。影音支援互動字幕、子母畫面、AB 複讀與桌面端本地語音轉寫。',
      },
      {
        title: 'AI 與知識庫',
        body: '支援單書伴讀與跨書庫問答，輸出原著引用及 Markdown / Mermaid 圖表，用戶端具備本地混合檢索（FTS5 + 向量）。可自由接入主流模型 API 或本地 Ollama，私密書架預設完全隔離。',
      },
      {
        title: '外掛與同步',
        body: '採用開放沙盒 .plipx 外掛規範，擴充書源、影音來源、詞典與筆記匯出。書庫本地優先儲存，可選自有 WebDAV 雲端同步與區域網路加速，涵蓋 macOS、Windows、Linux、iOS、Android、Android 墨水屏與網頁版（PWA）。',
      },
    ],
    faqHeading: '常見問題',
    faqLead: '關於本地儲存、格式相容、翻譯、同步與外掛的常見說明。',
    faqs: [
      {
        question: 'Plip 需要註冊帳號嗎？書籍會上傳到官方伺服器嗎？',
        answer: '不需要帳號即可開始閱讀。Plip 採用本地優先架構，匯入的電子書、閱讀進度、畫線筆記、譯文與 AI 對話預設僅保存在本機，不會自動上傳至 Plip 伺服器，也支援隨時匯出本地整庫 ZIP 備份。',
      },
      {
        question: '支援哪些閱讀格式？掃描版 PDF 可以做 OCR 嗎？',
        answer: '支援 EPUB、PDF、MOBI/AZW3、FB2、DjVu、TXT、Markdown、DOCX/RTF/ODT、CBZ/CBR 漫畫、本地影音與網頁文章擷取。原版 PDF 支援自動裁邊、重排與掃描檔 OCR——macOS 與 iOS 支援離線 Apple Vision OCR，全平台支援視覺模型 OCR。',
      },
      {
        question: '離線翻譯、AI 翻譯與語言精讀如何運作？',
        answer: '涵蓋 10 種目標語言並支援古文譯白話，可切換行間或雙語對照閱讀。引擎可選輕量離線翻譯（Bergamot）、用戶端高精度本地模型（llama.cpp）、桌面端加密即時翻譯卸載或自配 AI 模型，並可匯出整書雙語 EPUB；同時內建離線拼音與英語自然發音拆解、詞典查詞、語法解析與生詞本間隔複習。',
      },
      {
        question: 'WebDAV 雲端同步與私密書架如何保障隱私？',
        answer: '雲端同步完全可選，僅將資料寫入你自己設定的 WebDAV 雲端硬碟目錄，Plip 伺服器不儲存書庫內容、WebDAV 憑證或 AI 對話；用戶端支援直連 WebDAV 與區域網路加速。放入私密書架的書籍嚴格隔離於本機，不參與雲端同步、全書庫 AI 索引或外部外掛存取。',
      },
      {
        question: '.plipx 外掛系統與本地 AI（如 Ollama）支援哪些能力？',
        answer: '內建 AI 與筆記模組可依需求開關；第三方 .plipx 外部外掛執行於隔離沙盒並採用 Ed25519 簽章驗證，可擴充書源、影音來源、劃詞詞典與筆記匯出（App Store 建置預設不含外部外掛載入器）。AI 問書支援主流模型 API 與本地 Ollama，用戶端具備本地 FTS5 與向量混合檢索。',
      },
      {
        question: 'Plip 支援哪些平台與裝置？',
        answer: '涵蓋 macOS（Apple 晶片）、Windows、Linux、iOS（TestFlight 測試版）、Android（APK）、Android 墨水屏輕量專版以及無需安裝的網頁版閱讀器（PWA，/app/），全平台均採用免費、本地優先模式。',
      },
    ],
  },
  en: {
    title: 'Plip · Local-First Ebook, PDF & Comic Reader',
    description: 'Free, local-first reader for ebooks, PDFs, comics & media — no account needed. Offline & AI translation, PDF OCR, notes, AI Q&A, .plipx plugins & WebDAV sync.',
    keywords: 'local-first ebook reader, EPUB reader, PDF OCR reader, comic reader, CBZ CBR, offline translation, bilingual reader, Android E-Ink reader, WebDAV sync, Ollama AI reader, .plipx plugins',
    privacyPolicy: 'Privacy Policy',
    homeAria: 'Plip Home',
    navAria: 'Main navigation',
    webReader: 'Web App',
    plugins: 'Plugins',
    pluginDocs: 'Plugin Docs',
    pluginDocsAria: 'Plugin development documentation',
    pluginsSectionHeading: 'Plugins & Sources',
    pluginsSectionLead: 'Toggle built-in modules anytime, or subscribe to sandboxed .plipx sources for books, media, dictionaries, and note exporters.',
    browsePlugins: 'Browse Plugins',
    pluginSources: [
      {
        id: 'official',
        href: '/plugins/#source-official',
        title: 'Official Plugins',
        sourceLabel: 'plip.ycheung.cn/plugins',
        items: [
          {
            id: 'plip.ai',
            icon: 'ai',
            name: 'AI Assistant',
            tag: 'Built-in',
            desc: 'Chapter companion, library-wide Q&A, and web search.',
          },
          {
            id: 'plip.notes',
            icon: 'notes',
            name: 'Notes',
            tag: 'Built-in',
            desc: 'Highlights, thought cards, and Markdown export.',
          },
        ],
      },
      {
        id: 'community',
        href: '/plugins/#source-community',
        title: 'Community Plugins',
        sourceLabel: 'github:pskishere/plip-community-plugins',
        items: [
          {
            id: 'plip.youtube',
            icon: 'youtube',
            name: 'YouTube Source',
            tag: 'Media',
            desc: 'Import videos, playlists, subscriptions, and subtitles.',
          },
          {
            id: 'plip.zlib',
            icon: 'zlib',
            name: 'zlib Source',
            tag: 'Books',
            desc: 'Search and import ebooks from Z-Library.',
          },
        ],
      },
    ],
    languageAria: 'Choose language',
    tagline: 'Reader for ebooks, PDFs, and comics',
    downloadsAria: 'Installers',
    downloadDmg: 'Download DMG',
    download: 'Download',
    downloadAria: target => `Download ${target}`,
    appleBetaLabel: 'Apple Beta',
    appleBetaDetail: 'iOS · TestFlight',
    appleBetaAria: 'Join Apple Beta on TestFlight for iOS',
    dmgTarget: 'DMG (macOS)',
    appleSilicon: ' · Apple Silicon',
    platformLabels: { android_eink: 'Android E-Ink' },
    releaseEmpty: 'New release coming soon',
    librarySrc: '/plip-library-en.webp',
    mobileSrc: '/plip-library-mobile-en.webp',
    libraryAlt: 'Plip bookshelf interface',
    mobileAlt: 'Plip mobile bookshelf interface',
    previewsAria: 'Feature interface previews',
    previewsEyebrow: 'Interface',
    previewsHeading: 'Designed for deep reading and study',
    previewsLead: 'Calm typography, bilingual translation, structured notes, library-wide AI Q&A, and modular plugins in one coherent workspace.',
    readHeading: 'Read',
    readBody: 'Distraction-free typography with paper textures, single-page, two-page spread, and scroll modes for EPUB, original PDF, and comics.',
    readAlt: 'Plip reading view with paper texture and customizable typography',
    notesHeading: 'Notes & Highlights',
    notesBody: 'Organize color-coded highlights and thought cards in one place with full-text filtering, jump-to-passage links, and Markdown export.',
    notesAlt: 'Plip notes and highlights management view',
    previews: [
      {
        src: '/plip-reading-en.webp',
        title: 'Read',
        body: 'Distraction-free typography with paper textures, single-page, two-page spread, and scroll modes for EPUB, original PDF, and comics.',
        alt: 'Plip reading view with paper texture and customizable typography',
      },
      {
        src: '/plip-translation-en.webp',
        title: 'Translation & Study',
        body: 'Offline and AI side-by-side translation, Classical Chinese modernization, and full-book translation with instant lookup, word annotations, and grammar breakdowns.',
        alt: 'Plip bilingual side-by-side translation and language study view',
      },
      {
        src: '/plip-notes-en.webp',
        title: 'Notes & Highlights',
        body: 'Organize color-coded highlights and thought cards in one place with full-text filtering, jump-to-passage links, and Markdown export.',
        alt: 'Plip notes and highlights management view',
      },
      {
        src: '/plip-ai-en.webp',
        title: 'AI Companion & Library Q&A',
        body: 'Ask questions grounded in the current chapter or across your entire library, complete with source citations and one-click jumps to the passage.',
        alt: 'Plip AI companion and library knowledge-base Q&A view',
      },
      {
        src: '/plip-plugins-en.webp',
        title: 'Modular Plugins',
        body: 'Toggle built-in AI and note modules as needed, or install sandboxed .plipx plugins for book sources, video feeds, dictionaries, and note exporters.',
        alt: 'Plip modular plugins management view',
      },
      {
        src: '/plip-sync-en.webp',
        title: 'Local-First & WebDAV Sync',
        body: 'Your library lives on your device by default, with optional sync via your own WebDAV cloud, full local backup, and vocabulary review.',
        alt: 'Plip local-first storage, WebDAV cloud sync, and backup settings view',
      },
    ],
    capabilitiesHeading: 'Capabilities',
    capabilitiesLead: 'Local-first. Start reading without an account.',
    capabilities: [
      {
        title: 'Formats & Library',
        body: 'Import EPUB, PDF, MOBI, AZW3, FB2, DjVu, TXT, Markdown, DOCX, RTF, ODT, CBZ/CBR comics, local audio/video, and web articles. Organize with shelves and full-text search, plus Wi-Fi transfer and private shelves in native apps.',
      },
      {
        title: 'Reading & PDF',
        body: 'Switch cleanly between single-page, two-page spread, and scroll layouts with paper textures, custom fonts, and Simplified/Traditional conversion. PDFs support margin cropping, reflow, and scanned OCR (offline on Apple devices, vision-model OCR everywhere).',
      },
      {
        title: 'Translation & Study',
        body: 'Translate across 10 target languages including Classical-to-modern Chinese via lightweight offline engines, native local models, or AI with full-book export. Study inline with offline Pinyin, English phonics breakdowns, dictionary lookup, spaced-repetition review, and grammar analysis.',
      },
      {
        title: 'Audio & Video',
        body: 'Listen with neural TTS or native offline voices (including voice cloning and offline audiobook packs) with live highlight tracking and listen-while-translating. Study audio and video with interactive subtitles, Picture-in-Picture, A–B loops, and local desktop transcription.',
      },
      {
        title: 'AI & Knowledge',
        body: 'Chat with a single book or query your whole library with source citations and Markdown/Mermaid diagrams, powered by local hybrid search (FTS5 + vector) in native apps. Connect major model APIs or local Ollama while keeping private shelves strictly isolated.',
      },
      {
        title: 'Plugins & Sync',
        body: 'Extend book sources, video feeds, dictionaries, and note exporters through open, sandboxed .plipx plugins. Store everything locally with optional self-hosted WebDAV sync and LAN acceleration across macOS, Windows, Linux, iOS, Android, Android E-Ink, and Web (PWA).',
      },
    ],
    faqHeading: 'FAQ',
    faqLead: 'Answers on local-first storage, formats, translation, sync, and plugins.',
    faqs: [
      {
        question: 'Does Plip require an account or upload my books to a cloud server?',
        answer: 'No. Plip is local-first and requires no account to start reading. Your books, progress, highlights, notes, translations, and AI conversations stay on your device by default. Plip never collects your library, and you can export or restore full local ZIP backups anytime.',
      },
      {
        question: 'Which ebook, document, comic, and media formats are supported — and how does PDF OCR work?',
        answer: 'Plip imports EPUB, PDF, MOBI/AZW3, FB2, DjVu, TXT, Markdown, DOCX/RTF/ODT, CBZ/CBR comics, local audio/video files, and extracted web articles. PDFs support automatic margin cropping, reflow, offline Apple Vision OCR on macOS and iOS, and AI vision-model OCR on every platform.',
      },
      {
        question: 'How do offline translation, AI translation, and language study work?',
        answer: 'Plip translates across 10 target languages (including Classical-to-modern Chinese) in side-by-side or inline views using offline Bergamot Translator, native local llama.cpp models, encrypted desktop live-translation offload, or your own AI APIs, with translated EPUB export. Study tools include offline Pinyin, English phonics breakdowns, dictionary lookup, grammar breakdowns, and spaced-repetition vocabulary cards.',
      },
      {
        question: 'How do WebDAV cloud sync and Private Shelf protect my privacy?',
        answer: 'Cloud sync is optional and writes only to your own WebDAV storage directory, with optional LAN peer acceleration. Plip servers never store your books, WebDAV credentials, or AI conversations. Books in Private Shelf remain strictly on-device and are excluded from cloud sync, library-wide AI indexing, and external plugins.',
      },
      {
        question: 'How do .plipx plugins and local AI models like Ollama work?',
        answer: 'Built-in AI and Notes modules can be toggled off anytime, while sandboxed, Ed25519-signed .plipx plugins extend book sources, media feeds, dictionaries, and note exporters (omitted in App Store builds). AI Q&A works with major model APIs or fully local Ollama, backed by local FTS5 + vector hybrid search in native apps.',
      },
      {
        question: 'Which platforms does Plip support?',
        answer: 'Plip runs on macOS (Apple Silicon), Windows, Linux, iOS (TestFlight beta), Android (APK), Android E-Ink (dedicated lightweight build), and directly in the browser as an offline-capable Web Reader PWA (/app/) — free and local-first across all platforms.',
      },
    ],
  },
  ja: {
    title: 'Plip · ローカル優先の電子書籍・PDF・コミックリーダー',
    description: 'アカウント不要・無料のローカル優先電子書籍・PDF・コミック・メディアリーダー。オフライン／AI 対訳、PDF OCR、ノート、オフライン朗読、AI 質問、WebDAV 同期対応。',
    keywords: 'ローカル優先電子書籍リーダー, EPUB リーダー, PDF OCR, コミックリーダー, オフライン翻訳, 対訳リーダー, Android E-Ink, WebDAV 同期, Ollama AI, .plipx プラグイン',
    privacyPolicy: 'プライバシーポリシー',
    homeAria: 'Plip ホーム',
    navAria: 'メインナビゲーション',
    webReader: 'Web版',
    plugins: 'プラグイン',
    pluginDocs: '開発ガイド',
    pluginDocsAria: 'プラグイン開発ドキュメント',
    pluginsSectionHeading: 'プラグインとソース',
    pluginsSectionLead: '内蔵モジュールを自由に切り替え、サンドボックス化された .plipx ソースで書源・動画・辞書・ノート出力を拡張できます。',
    browsePlugins: 'プラグインを見る',
    pluginSources: [
      {
        id: 'official',
        href: '/plugins/#source-official',
        title: '公式プラグイン',
        sourceLabel: 'plip.ycheung.cn/plugins',
        items: [
          {
            id: 'plip.ai',
            icon: 'ai',
            name: 'AI アシスタント',
            tag: '内蔵',
            desc: '章ごとの伴読、蔵書横断 Q&A、Web 検索。',
          },
          {
            id: 'plip.notes',
            icon: 'notes',
            name: 'ノート',
            tag: '内蔵',
            desc: 'ハイライト、メモカード、Markdown 書き出し。',
          },
        ],
      },
      {
        id: 'community',
        href: '/plugins/#source-community',
        title: 'コミュニティプラグイン',
        sourceLabel: 'github:pskishere/plip-community-plugins',
        items: [
          {
            id: 'plip.youtube',
            icon: 'youtube',
            name: 'YouTube ソース',
            tag: '動画',
            desc: '動画・再生リスト・登録チャンネル・字幕を取り込みます。',
          },
          {
            id: 'plip.zlib',
            icon: 'zlib',
            name: 'zlib ソース',
            tag: '書源',
            desc: 'Z-Library の電子書籍を検索してインポートします。',
          },
        ],
      },
    ],
    languageAria: '言語を選択',
    tagline: '電子書籍・PDF・コミックリーダー',
    downloadsAria: 'インストーラー',
    downloadDmg: 'DMG をダウンロード',
    download: 'ダウンロード',
    downloadAria: target => `${target} をダウンロード`,
    appleBetaLabel: 'Apple Beta',
    appleBetaDetail: 'iOS · TestFlight',
    appleBetaAria: 'iOS 向け Apple Beta（TestFlight）に参加',
    dmgTarget: 'DMG（macOS）',
    appleSilicon: ' · Apple シリコン',
    platformLabels: { android_eink: 'Android E-Ink' },
    releaseEmpty: '新しいバージョンを準備中です',
    librarySrc: '/plip-library-en.webp',
    mobileSrc: '/plip-library-mobile-en.webp',
    libraryAlt: 'Plip 本棚画面',
    mobileAlt: 'Plip モバイル本棚画面',
    previewsAria: '主要機能の画面プレビュー',
    previewsEyebrow: 'インターフェース',
    previewsHeading: '深い読書と精読のための設計',
    previewsLead: '落ち着いた組版、対訳翻訳、ノート整理、蔵書横断の AI 質問、プラグイン拡張までを一つの空間に。',
    readHeading: '読む',
    readBody: '紙の質感と落ち着いた組版。単ページ・見開き・スクロールを切り替え、EPUB・原版 PDF・コミックに対応。',
    readAlt: '紙の質感と組版設定を備えた Plip の読書画面',
    notesHeading: 'ノートとメモ',
    notesBody: '色分けハイライトとメモカードを一元管理。全文フィルター、原文ジャンプ、Markdown 書き出しに対応。',
    notesAlt: 'Plip のノート・ハイライト管理画面',
    previews: [
      {
        src: '/plip-reading-en.webp',
        title: '読む',
        body: '紙の質感と落ち着いた組版。単ページ・見開き・スクロールを切り替え、EPUB・原版 PDF・コミックに対応。',
        alt: '紙の質感と組版設定を備えた Plip の読書画面',
      },
      {
        src: '/plip-translation-en.webp',
        title: '翻訳と精読',
        body: 'オフライン・AI によるリアルタイム対訳、古文の現代語訳や全書翻訳に対応。辞書引き・語彙注釈・文法解説で精読を支援。',
        alt: 'Plip の対訳翻訳と精読画面',
      },
      {
        src: '/plip-notes-en.webp',
        title: 'ノートとメモ',
        body: '色分けハイライトとメモカードを一元管理。全文フィルター、原文ジャンプ、Markdown 書き出しに対応。',
        alt: 'Plip のノート・ハイライト管理画面',
      },
      {
        src: '/plip-ai-en.webp',
        title: 'AI アシスタント',
        body: '現在の章や蔵書全体の意味検索をもとに回答を生成。原典の引用とワンクリックの原文ジャンプ付き。',
        alt: 'Plip の AI アシスタントと蔵書 Q&A 画面',
      },
      {
        src: '/plip-plugins-en.webp',
        title: 'プラグイン拡張',
        body: '内蔵の AI・ノート機能はオン／オフ自在。.plipx プラグインで書源、動画ソース、辞書、ノート出力を拡張できます。',
        alt: 'Plip のプラグイン管理画面',
      },
      {
        src: '/plip-sync-en.webp',
        title: 'ローカル優先と同期',
        body: '蔵書はデフォルトで端末に保存。手持ちの WebDAV クラウドでのマルチデバイス同期、ローカル一括バックアップ、単語帳復習に対応。',
        alt: 'Plip のローカル保存と WebDAV 同期設定画面',
      },
    ],
    capabilitiesHeading: '機能一覧',
    capabilitiesLead: 'ローカル優先。アカウントなしですぐに読み始められます。',
    capabilities: [
      {
        title: '形式と本棚',
        body: 'EPUB・PDF・MOBI・AZW3・FB2・DjVu・TXT・Markdown・DOCX・RTF・ODT、CBZ/CBR コミック、ローカル音声・動画や Web 記事抽出に対応。本棚整理と全文検索に加え、アプリ版では Wi-Fi 転送と非公開本棚も利用可能。',
      },
      {
        title: '組版と PDF',
        body: '単ページ・見開き・スクロールを自在に切り替え、紙の質感・カスタムフォント・簡体／繁体変換に対応。PDF は余白トリミング・リフロー・スキャン OCR（Apple 端末ではオフライン OCR、全環境でビジョンモデル OCR）を備えます。',
      },
      {
        title: '翻訳と精読',
        body: '古文の現代語訳を含む 10 言語に対応し、軽量オフライン翻訳、アプリ版の高精度ローカルモデル、AI 翻訳と全書書き出しを選択可能。オフラインピンイン・英語フォニックス分解、辞書引き、単語帳の間隔反復や文法解析も利用できます。',
      },
      {
        title: '朗読と影音',
        body: 'オンラインのニューラル音声に加え、アプリ版ではローカル音声読み上げ（音声クローン・オフライン朗読パック対応）と同期ハイライト・同時翻訳を実現。動画・音声は対話型字幕、PiP、AB リピート、デスクトップ版ローカル文字起こしに対応。',
      },
      {
        title: 'AI と知識ベース',
        body: '1 冊ごとの伴読から蔵書横断 Q&A まで、原典引用や Markdown / Mermaid 図解つきで回答し、アプリ版ではローカルハイブリッド検索（FTS5＋ベクトル）に対応。主要モデル API やローカル Ollama に接続でき、非公開本棚は完全に隔離されます。',
      },
      {
        title: 'プラグインと同期',
        body: 'サンドボックス化された .plipx 仕様で書源・動画ソース・辞書・ノート出力を拡張。蔵書はローカル優先で保存し、手持ちの WebDAV 同期や LAN 高速化に対応。macOS・Windows・Linux・iOS・Android・Android E-Ink・Web（PWA）を網羅します。',
      },
    ],
    faqHeading: 'よくある質問',
    faqLead: 'ローカル保存、対応形式、翻訳、同期、プラグインについて。',
    faqs: [
      {
        question: 'Plip の利用にアカウント登録は必要ですか？蔵書はサーバーに保存されますか？',
        answer: 'アカウント不要ですぐに使い始められます。Plip はローカル優先設計のため、書籍・読書進捗・ハイライト・ノート・訳文・AI 会話履歴はデフォルトで端末内にのみ保存され、Plip のサーバーへ自動アップロードされることはありません。ローカル一括 ZIP バックアップにも対応しています。',
      },
      {
        question: 'どのファイル形式に対応していますか？スキャン PDF の OCR もできますか？',
        answer: 'EPUB、PDF、MOBI/AZW3、FB2、DjVu、TXT、Markdown、DOCX/RTF/ODT、CBZ/CBR コミック、ローカル音声・動画、Web 記事抽出に対応しています。PDF は余白の自動トリミング、リフロー、スキャン OCR（macOS/iOS はオフライン Apple Vision OCR、全プラットフォームでビジョンモデル OCR）を利用できます。',
      },
      {
        question: 'オフライン翻訳・AI 翻訳や語学学習はどのように機能しますか？',
        answer: '古文の現代語訳を含む 10 言語に対応し、対訳・インライン翻訳を切り替えられます。軽量オフライン翻訳（Bergamot）、アプリ版のローカルモデル（llama.cpp）、デスクトップへの暗号化リアルタイム翻訳オフロード、手持ちの AI API を選択でき、翻訳済み EPUB 書き出しも可能です。オフラインピンイン・英語フォニックス分解、辞書引き、文法解説、単語帳の間隔反復学習も備えています。',
      },
      {
        question: 'WebDAV 同期と非公開本棚のプライバシー保護はどうなっていますか？',
        answer: 'クラウド同期は任意機能で、ユーザー自身の WebDAV ストレージのみに保存されます（LAN 高速化対応）。Plip サーバーは蔵書、WebDAV 認証情報、AI 会話を一切保存しません。非公開本棚の書籍は端末内に完全隔離され、クラウド同期・蔵書横断 AI 検索・外部プラグインから除外されます。',
      },
      {
        question: '.plipx プラグインや Ollama などのローカル AI に対応していますか？',
        answer: '内蔵の AI・ノート機能は個別にオン／オフでき、サンドボックス実行と Ed25519 署名検証を備えた .plipx プラグインで書源・動画ソース・辞書・ノート出力を拡張できます（App Store 版では外部プラグイン機能を除外）。AI 質問は主要モデル API やローカル Ollama に対応し、アプリ版ではローカル FTS5＋ベクトルハイブリッド検索を使用します。',
      },
      {
        question: '対応プラットフォームを教えてください。',
        answer: 'macOS（Apple シリコン）、Windows、Linux、iOS（TestFlight ベータ）、Android（APK）、Android E-Ink 軽量専用版、およびブラウザでそのまま使える Web 版リーダー（PWA、/app/）に対応しており、いずれも無料・ローカル優先で利用できます。',
      },
    ],
  },
};

export function siteCopy(locale) {
  return SITE_COPY[locale] ?? SITE_COPY[DEFAULT_SITE_LOCALE];
}
