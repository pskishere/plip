export const WIKI_PAGE_KINDS = ['summary', 'entity', 'concept', 'theme'] as const;

export type WikiPageKind = (typeof WIKI_PAGE_KINDS)[number];

export const WIKI_ISSUE_KINDS = ['contradiction', 'gap', 'needs_review'] as const;

export type WikiIssueKind = (typeof WIKI_ISSUE_KINDS)[number];

export const WIKI_ISSUE_STATUSES = ['open', 'resolved'] as const;

export type WikiIssueStatus = (typeof WIKI_ISSUE_STATUSES)[number];

/**
 * Retrieval score multiplier for curated Personal Library Wiki pages
 * (inspired by WeKnora's `wiki_boost.go`), capped at 0.99 during search.
 */
export const WIKI_BOOST_FACTOR = 1.3;

export const WIKI_STORAGE_KEY = 'plip.ai.libraryWiki.v1';
export const WIKI_PLUGIN_ID = 'plip.ai';
export const DEFAULT_MAX_WIKI_PAGES = 400;
export const DEFAULT_MAX_REVISIONS_PER_PAGE = 10;

export interface WikiSourceRef {
  readonly bookId: string;
  readonly bookTitle?: string;
  readonly chapterIndex: number;
  readonly blockStart: number;
  readonly blockEnd: number;
  readonly chunkId?: string;
  readonly quote?: string;
}

export interface WikiIssue {
  readonly id: string;
  readonly kind: WikiIssueKind;
  readonly description: string;
  readonly relatedSlugs: ReadonlyArray<string>;
  readonly status: WikiIssueStatus;
  readonly createdAt: number;
  readonly resolvedAt?: number;
}

export interface WikiRevision {
  readonly revision: number;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly categoryPath: ReadonlyArray<string>;
  readonly aliases: ReadonlyArray<string>;
  readonly sourceRefs: ReadonlyArray<WikiSourceRef>;
  readonly reason?: string;
  readonly savedAt: number;
}

export interface WikiPage {
  readonly slug: string;
  readonly kind: WikiPageKind;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly aliases: ReadonlyArray<string>;
  readonly categoryPath: ReadonlyArray<string>;
  readonly outgoingLinks: ReadonlyArray<string>;
  readonly sourceRefs: ReadonlyArray<WikiSourceRef>;
  readonly issues: ReadonlyArray<WikiIssue>;
  readonly revision: number;
  readonly revisions: ReadonlyArray<WikiRevision>;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface WikiStorageAdapter {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface WikiLinkRef {
  readonly slug: string;
  readonly label?: string;
}

export interface LibraryWikiStoreOptions {
  readonly storage?: WikiStorageAdapter;
  readonly storageKey?: string;
  readonly maxPages?: number;
  readonly maxRevisionsPerPage?: number;
  readonly now?: () => number;
  readonly isPrivateBookId?: (bookId: string) => boolean;
}

export interface UpsertWikiPageInput {
  readonly slug?: string;
  readonly kind: WikiPageKind;
  readonly title: string;
  readonly summary?: string;
  readonly content: string;
  readonly aliases?: ReadonlyArray<string>;
  readonly categoryPath?: ReadonlyArray<string>;
  readonly sourceRefs?: ReadonlyArray<WikiSourceRef>;
  readonly reason?: string;
  readonly isPrivate?: boolean;
}

export interface UpsertWikiPageResult {
  readonly stored: boolean;
  readonly action: 'created' | 'updated' | 'rejected';
  readonly reason?: 'private_book_rejected' | 'invalid_input';
  readonly page?: WikiPage;
  readonly evictedSlugs?: ReadonlyArray<string>;
}

export interface ReplaceWikiTextOptions {
  readonly isPrivate?: boolean;
  readonly replaceAll?: boolean;
}

export interface ReplaceWikiTextResult {
  readonly updated: boolean;
  readonly reason?:
    | 'private_book_rejected'
    | 'invalid_input'
    | 'page_not_found'
    | 'text_not_found';
  readonly page?: WikiPage;
}

export interface RollbackWikiPageOptions {
  readonly isPrivate?: boolean;
}

export interface RollbackWikiPageResult {
  readonly rolledBack: boolean;
  readonly reason?: 'private_book_rejected' | 'page_not_found' | 'revision_not_found';
  readonly page?: WikiPage;
}

export interface FlagWikiIssueInput {
  readonly kind: WikiIssueKind;
  readonly description: string;
  readonly relatedSlugs?: ReadonlyArray<string>;
  readonly isPrivate?: boolean;
}

export interface FlagWikiIssueResult {
  readonly flagged: boolean;
  readonly reason?: 'private_book_rejected' | 'invalid_input' | 'page_not_found';
  readonly issue?: WikiIssue;
  readonly page?: WikiPage;
}

export interface ResolveWikiIssueResult {
  readonly resolved: boolean;
  readonly reason?: 'private_book_rejected' | 'page_not_found' | 'issue_not_found';
  readonly issue?: WikiIssue;
  readonly page?: WikiPage;
}

export interface WikiListIndexOptions {
  readonly kind?: WikiPageKind;
  readonly category?: string;
  readonly bookId?: string;
  readonly limit?: number;
}

export interface WikiIndexEntry {
  readonly slug: string;
  readonly kind: WikiPageKind;
  readonly title: string;
  readonly summary: string;
  readonly aliases: ReadonlyArray<string>;
  readonly categoryPath: ReadonlyArray<string>;
  readonly bookIds: ReadonlyArray<string>;
  readonly outgoingLinkCount: number;
  readonly backlinkCount: number;
  readonly openIssueCount: number;
  readonly revision: number;
  readonly updatedAt: number;
}

export interface WikiSearchOptions {
  readonly bookIds?: ReadonlyArray<string>;
  readonly kinds?: ReadonlyArray<WikiPageKind>;
  readonly limit?: number;
  readonly applyWikiBoost?: boolean;
}

export interface WikiSearchMatch {
  readonly page: WikiPage;
  readonly score: number;
  readonly rawScore: number;
  readonly boosted: boolean;
  readonly matchedTerms: ReadonlyArray<string>;
}

export interface ObsidianMarkdownFile {
  readonly path: string;
  readonly markdown: string;
}

export interface WikiIngestChunk {
  readonly chunkId?: string;
  readonly bookId?: string;
  readonly bookTitle?: string;
  readonly chapterIndex: number;
  readonly blockStart: number;
  readonly blockEnd: number;
  readonly text: string;
  readonly chapterTitle?: string;
}

export interface WikiHandledChunk {
  readonly handle: string;
  readonly chunk: WikiIngestChunk;
  readonly sourceRef: WikiSourceRef;
}

export interface WikiCandidateSkeleton {
  readonly slug: string;
  readonly kind: WikiPageKind;
  readonly title: string;
  readonly summary: string;
  readonly content: string;
  readonly aliases: ReadonlyArray<string>;
  readonly categoryPath?: ReadonlyArray<string>;
}

export interface WikiIngestBookInput {
  readonly id: string;
  readonly title: string;
  readonly author?: string;
  readonly isPrivate?: boolean;
  readonly language?: string;
}
