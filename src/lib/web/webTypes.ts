import type { BookBlock } from '../../types/book';

export interface WebCapturePagination {
  nextUrl?: string;
  prevUrl?: string;
}

export interface WebCaptureMetrics {
  textChars?: number;
  shadowRootsFlattened?: number;
  iframesFlattened?: number;
  hiddenNodesMarked?: number;
  fixedOverlaysMarked?: number;
  imagesHydrated?: number;
  viewportWidth?: number;
}

export interface WebCaptureSnapshot {
  url: string;
  title: string;
  html: string;
  canonicalUrl?: string;
  lang?: string;
  selectedHtml?: string;
  pickedSelector?: string;
  pagination?: WebCapturePagination;
  metrics?: WebCaptureMetrics;
}

export interface FetchedWebResource {
  url: string;
  status: number;
  contentType: string;
  charset: string;
  html: string;
  binaryBase64?: string | null;
  fileName?: string | null;
}

export interface ReaderWebViewNavState {
  url: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  mediaPlaying?: boolean;
}

export interface LocalizedWebAsset {
  originalUrl: string;
  assetUrl: string;
  width?: number | null;
  height?: number | null;
}

export interface WebQualityReport {
  substantiveChars: number;
  totalChars: number;
  paragraphCount: number;
  imageCount: number;
  blocked: boolean;
  blockedReason?: 'captcha' | 'js_required' | 'login_wall' | 'spa_shell';
  needsWebView: boolean;
  reasons: string[];
}

export interface SiteExtractionRule {
  id: string;
  name: string;
  /** Hostname suffixes (e.g. 'mp.weixin.qq.com', 'zhihu.com'). */
  hosts: string[];
  /** Optional URL pathname regex. */
  pathPattern?: RegExp;
  /** Optional DOM predicate so a rule only activates when expected markup is present. */
  matchDocument?: (doc: Document, url: string) => boolean;
  contentSelectors: string[];
  titleSelectors?: string[];
  authorSelectors?: string[];
  dateSelectors?: string[];
  removeSelectors?: string[];
  preferWebView?: boolean;
  preferDesktopUa?: boolean;
  /** Custom DOM pre-processing hook before extraction. */
  prepareDocument?: (doc: Document, url: string) => void;
}

export interface SiteAdapterExtraction {
  ruleId: string;
  title?: string;
  author?: string;
  siteName?: string;
  publishedAt?: string;
  contentRoot?: Element;
}

export interface ExtractedWebPage {
  title: string;
  author: string;
  publisher: string;
  description: string;
  publishedAt?: string;
  language?: string;
  canonicalUrl?: string;
  heroImage?: string;
  blocks: BookBlock[];
  pagination?: WebCapturePagination;
  extractorUsed: string;
  usedWebView: boolean;
  hasSelection?: boolean;
}

export interface WebParseOptions {
  signal?: AbortSignal;
  force?: boolean;
  /** Prefer capturing from the currently open live embedded reader WebView. */
  preferLiveWebView?: boolean;
  /** Allow capturing from the live WebView even if user navigated to another host. */
  allowCrossHostLiveCapture?: boolean;
  /** When true, extract only the user's highlighted selection from the live WebView if present. */
  selectionOnly?: boolean;
  /** Optional explicit CSS selector chosen via the visual Element Picker. */
  pickedSelector?: string;
  /** Force offscreen WebView rendering even if static HTML succeeds. */
  preferWebView?: boolean;
  /** Override mobile/desktop UA for offscreen WebView scraping. */
  desktopMode?: boolean;
  /** Pre-captured live snapshot (skips refetch). */
  snapshot?: WebCaptureSnapshot;
}
