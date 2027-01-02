import { z } from 'zod';
import type {
  AgentPluginToolHost,
  AgentToolContribution,
  KnowledgeProviderContribution,
  KnowledgeQuery,
  KnowledgeSnippet,
  KnowledgeSnippetKind,
  PlipPluginContext,
} from '../../../core/plugins/hostSdkCore';
import {
  WIKI_ISSUE_KINDS,
  WIKI_PAGE_KINDS,
  WIKI_PLUGIN_ID,
  type WikiPageKind,
  type WikiSourceRef,
} from './types';
import {
  LibraryWikiStore,
  defaultLibraryWikiStore,
} from './wikiStore';

export const LIBRARY_WIKI_PROVIDER_ID = 'ai.library-wiki';
export const LIBRARY_WIKI_TOOL_PROVIDER_ID = 'ai.library-wiki-tools';
export const LIBRARY_WIKI_PLUGIN_ID = WIKI_PLUGIN_ID;
export const LIBRARY_WIKI_PROVIDER_PRIORITY = 65;

const MAX_SNIPPET_CONTENT_CHARS = 1200;

export interface LibraryWikiKnowledgeProvider extends KnowledgeProviderContribution {
  readonly priority: number;
  readonly sourceKind: 'wiki';
}

export interface LibraryWikiToolProvider {
  readonly id: string;
  readonly pluginId: string;
  readonly load: Parameters<PlipPluginContext['registerAgentTools']>[0];
}

interface ExtendedToolHostHints {
  readonly isPrivateContext?: boolean;
  readonly book?: { readonly id?: string; readonly title?: string; readonly isPrivate?: boolean };
  readonly books?: ReadonlyArray<{
    readonly id: string;
    readonly title?: string;
    readonly isPrivate?: boolean;
  }>;
}

function mapWikiKindToSnippetKind(kind: WikiPageKind): KnowledgeSnippetKind {
  switch (kind) {
    case 'entity':
    case 'concept':
      return 'glossary';
    case 'summary':
    case 'theme':
    default:
      return 'study';
  }
}

function isHostActiveContextPrivate<TTool>(host: AgentPluginToolHost<TTool>): boolean {
  const ext = host as AgentPluginToolHost<TTool> & ExtendedToolHostHints;
  if (ext.isPrivateContext === true || ext.book?.isPrivate === true) {
    return true;
  }
  if (host.visibleBooks.length > 0 && host.visibleBooks.every((book) => book.isPrivate === true)) {
    return true;
  }
  const activeBook = host.resolveBook(undefined);
  if (activeBook?.isPrivate === true) {
    return true;
  }
  return false;
}

function resolvePublicBookForWikiTool<TTool>(
  host: AgentPluginToolHost<TTool>,
  store: LibraryWikiStore,
  requestedBookId?: string,
):
  | { readonly ok: true; readonly bookId?: string; readonly bookTitle?: string }
  | { readonly ok: false; readonly reason: 'private_book_excluded' | 'book_not_visible' } {
  if (isHostActiveContextPrivate(host)) {
    return { ok: false, reason: 'private_book_excluded' };
  }

  const trimmedBook = requestedBookId?.trim();
  if (!trimmedBook) {
    return { ok: true };
  }

  if (store.isPrivateBook(trimmedBook)) {
    return { ok: false, reason: 'private_book_excluded' };
  }

  const lowerQuery = trimmedBook.toLowerCase();
  const ext = host as AgentPluginToolHost<TTool> & ExtendedToolHostHints;

  if (Array.isArray(ext.books)) {
    const matchedInAll = ext.books.find(
      (b) => b.id === trimmedBook || (b.title && b.title.toLowerCase() === lowerQuery),
    );
    if (matchedInAll?.isPrivate === true) {
      return { ok: false, reason: 'private_book_excluded' };
    }
  }

  const matchedVisible = host.visibleBooks.find(
    (b) => b.id === trimmedBook || b.title.toLowerCase() === lowerQuery,
  );
  if (matchedVisible?.isPrivate === true) {
    return { ok: false, reason: 'private_book_excluded' };
  }

  const resolved = host.resolveBook(trimmedBook);
  if (resolved?.isPrivate === true) {
    return { ok: false, reason: 'private_book_excluded' };
  }
  if (!resolved) {
    return { ok: false, reason: 'book_not_visible' };
  }
  if (store.isPrivateBook(resolved.id)) {
    return { ok: false, reason: 'private_book_excluded' };
  }

  return {
    ok: true,
    bookId: resolved.id,
    bookTitle: resolved.title,
  };
}

/**
 * Microkernel `knowledge.provider` contribution for Plip's Personal Library Wiki.
 * Strictly `public-only`: returns `[]` immediately in private contexts and
 * excludes any wiki page referencing a private book.
 */
export function createLibraryWikiKnowledgeProvider(
  store: LibraryWikiStore = defaultLibraryWikiStore,
): LibraryWikiKnowledgeProvider {
  return {
    id: LIBRARY_WIKI_PROVIDER_ID,
    pluginId: LIBRARY_WIKI_PLUGIN_ID,
    label: '个人书库 Wiki',
    order: LIBRARY_WIKI_PROVIDER_PRIORITY,
    priority: LIBRARY_WIKI_PROVIDER_PRIORITY,
    sourceKind: 'wiki',
    privacy: 'public-only',
    search(query: KnowledgeQuery): ReadonlyArray<KnowledgeSnippet> {
      if (query.isPrivateContext === true || query.signal?.aborted) {
        return [];
      }
      const rawLimit = query.limit ?? 6;
      const limit = Number.isFinite(rawLimit) ? Math.max(0, Math.floor(rawLimit)) : 6;
      if (limit === 0) return [];

      const matches = store.search(query.query ?? '', {
        bookIds: query.bookIds,
        limit,
        applyWikiBoost: true,
      });

      return matches.map(({ page, score, rawScore, boosted, matchedTerms }): KnowledgeSnippet => {
        const primaryRef = page.sourceRefs.find((ref) => !store.isPrivateBook(ref.bookId));
        const combinedContent = page.summary
          ? `${page.summary}\n\n${page.content}`
          : page.content;
        const snippetContent =
          combinedContent.length > MAX_SNIPPET_CONTENT_CHARS
            ? `${combinedContent.slice(0, MAX_SNIPPET_CONTENT_CHARS - 1)}…`
            : combinedContent;

        return {
          id: page.slug,
          providerId: LIBRARY_WIKI_PROVIDER_ID,
          kind: mapWikiKindToSnippetKind(page.kind),
          title: page.title,
          content: snippetContent,
          ...(primaryRef?.bookId ? { bookId: primaryRef.bookId } : {}),
          ...(primaryRef?.bookTitle ? { bookTitle: primaryRef.bookTitle } : {}),
          ...(primaryRef ? { chapterIndex: primaryRef.chapterIndex } : {}),
          score,
          metadata: {
            sourceKind: 'wiki',
            wikiSlug: page.slug,
            wikiKind: page.kind,
            revision: page.revision,
            boosted,
            rawScore,
            updatedAt: page.updatedAt,
            ...(page.categoryPath.length > 0 ? { categoryPath: page.categoryPath.join('/') } : {}),
            ...(page.aliases.length > 0 ? { aliases: page.aliases.join(',') } : {}),
            ...(matchedTerms.length > 0 ? { matchedTerms: matchedTerms.join(',') } : {}),
          },
        };
      });
    },
  };
}

/**
 * Build the `agent.tools` contributions for the Personal Library Wiki
 * (`wiki_search_pages`, `wiki_read_page`, `wiki_write_page`, `wiki_flag_issue`,
 * `wiki_list_index`), all strictly `public-only`.
 */
export function createLibraryWikiAgentToolContributions<TTool>(
  store: LibraryWikiStore = defaultLibraryWikiStore,
): ReadonlyArray<AgentToolContribution<AgentPluginToolHost<TTool>, TTool>> {
  return [
    {
      name: 'wiki_search_pages',
      label: '检索个人 Wiki',
      privacy: 'public-only',
      riskLevel: 'read',
      requiresApproval: false,
      category: 'wiki',
      pluginId: LIBRARY_WIKI_PLUGIN_ID,
      create: (host) =>
        host.createTool(
          async ({ query, book_id, kinds, limit }) => {
            const scope = resolvePublicBookForWikiTool(host, store, book_id);
            if (!scope.ok) {
              return JSON.stringify({
                _summary:
                  scope.reason === 'private_book_excluded'
                    ? '私密书籍上下文不允许检索个人 Wiki'
                    : '未找到对应的公开书籍',
                total: 0,
                pages: [],
                reason: scope.reason,
              });
            }

            const matches = store.search(query, {
              bookIds: scope.bookId ? [scope.bookId] : undefined,
              kinds,
              limit: limit ?? 8,
              applyWikiBoost: true,
            });

            return JSON.stringify({
              _summary: `检索到 ${matches.length} 篇 Wiki 页面`,
              total: matches.length,
              pages: matches.map(({ page, score, rawScore, boosted, matchedTerms }) => ({
                slug: page.slug,
                kind: page.kind,
                title: page.title,
                summary: page.summary,
                score,
                raw_score: rawScore,
                boosted,
                aliases: page.aliases,
                category_path: page.categoryPath,
                outgoing_links: page.outgoingLinks,
                source_books: [...new Set(page.sourceRefs.map((ref) => ref.bookId))],
                open_issues: page.issues.filter((i) => i.status === 'open').length,
                matched_terms: matchedTerms,
              })),
            });
          },
          {
            name: 'wiki_search_pages',
            description:
              'Search curated Personal Library Wiki pages (entities, concepts, themes, book summaries) using multilingual lexical matching with wiki boost. Strictly excludes private books.',
            schema: z.object({
              query: z.string().min(1).max(240).describe('Search query in any language'),
              book_id: z
                .string()
                .optional()
                .describe('Optional public book ID or title to scope results'),
              kinds: z
                .array(z.enum(WIKI_PAGE_KINDS))
                .optional()
                .describe('Optional filter by wiki page kind'),
              limit: z
                .number()
                .int()
                .min(1)
                .max(20)
                .optional()
                .describe('Maximum pages to return (default 8)'),
            }),
          },
        ),
    },
    {
      name: 'wiki_read_page',
      label: '阅读 Wiki 页面',
      privacy: 'public-only',
      riskLevel: 'read',
      requiresApproval: false,
      category: 'wiki',
      pluginId: LIBRARY_WIKI_PLUGIN_ID,
      create: (host) =>
        host.createTool(
          async ({ slug, include_backlinks, include_revisions }) => {
            if (isHostActiveContextPrivate(host)) {
              return JSON.stringify({
                _summary: '私密书籍上下文不允许读取个人 Wiki',
                found: false,
                reason: 'private_book_excluded',
              });
            }

            const page = store.getPage(slug);
            if (!page) {
              return JSON.stringify({
                _summary: `未找到 Wiki 页面：${slug}`,
                found: false,
                slug,
              });
            }

            const backlinks =
              include_backlinks === false
                ? undefined
                : store.getBacklinks(page.slug).map((b) => ({
                    slug: b.slug,
                    kind: b.kind,
                    title: b.title,
                  }));

            return JSON.stringify({
              _summary: `已读取 Wiki 页面：${page.title} (${page.slug})`,
              found: true,
              page: {
                slug: page.slug,
                kind: page.kind,
                title: page.title,
                summary: page.summary,
                content: page.content,
                aliases: page.aliases,
                category_path: page.categoryPath,
                outgoing_links: page.outgoingLinks,
                source_refs: page.sourceRefs,
                issues: page.issues,
                revision: page.revision,
                updated_at: page.updatedAt,
                ...(backlinks ? { backlinks } : {}),
                ...(include_revisions
                  ? {
                      revisions: page.revisions.map((r) => ({
                        revision: r.revision,
                        title: r.title,
                        reason: r.reason,
                        saved_at: r.savedAt,
                      })),
                    }
                  : {}),
              },
            });
          },
          {
            name: 'wiki_read_page',
            description:
              'Read the full Markdown content, citations, outgoing wikilinks, backlinks, and open issues of a Personal Library Wiki page by slug.',
            schema: z.object({
              slug: z
                .string()
                .min(1)
                .max(128)
                .describe('Canonical wiki slug, e.g. "concept/dichotomy-of-control" or "entity/marcus-aurelius"'),
              include_backlinks: z
                .boolean()
                .optional()
                .describe('Include pages linking to this page (default true)'),
              include_revisions: z
                .boolean()
                .optional()
                .describe('Include saved revision metadata (default false)'),
            }),
          },
        ),
    },
    {
      name: 'wiki_write_page',
      label: '编辑 Wiki 页面',
      privacy: 'public-only',
      riskLevel: 'write-reversible',
      requiresApproval: false,
      category: 'wiki',
      pluginId: LIBRARY_WIKI_PLUGIN_ID,
      create: (host) =>
        host.createTool(
          async ({
            slug,
            kind,
            title,
            summary,
            content,
            aliases,
            category_path,
            book_id,
            chapter_index,
            block_start,
            block_end,
            quote,
            find_text,
            replace_text,
            reason,
          }) => {
            const scope = resolvePublicBookForWikiTool(host, store, book_id);
            if (!scope.ok) {
              return JSON.stringify({
                _summary:
                  scope.reason === 'private_book_excluded'
                    ? '私密书籍内容不写入个人 Wiki'
                    : '未找到对应的可见公开书籍，未写入个人 Wiki',
                stored: false,
                reason: scope.reason,
              });
            }

            if (find_text !== undefined && replace_text !== undefined) {
              if (!slug?.trim()) {
                return JSON.stringify({
                  _summary: '局部替换 Wiki 文本需要提供页面 slug',
                  stored: false,
                  reason: 'invalid_input',
                });
              }
              const editResult = store.replaceTextInPage(
                slug,
                find_text,
                replace_text,
                reason,
                { isPrivate: false },
              );
              if (!editResult.updated || !editResult.page) {
                return JSON.stringify({
                  _summary: '未能更新 Wiki 页面文本',
                  stored: false,
                  reason: editResult.reason ?? 'invalid_input',
                });
              }
              const actionSummary = `已更新 Wiki 页面：${editResult.page.title} (r${editResult.page.revision})`;
              host.recordAction(actionSummary);
              return JSON.stringify({
                _summary: actionSummary,
                stored: true,
                action: 'replaced_text',
                page: {
                  slug: editResult.page.slug,
                  kind: editResult.page.kind,
                  title: editResult.page.title,
                  revision: editResult.page.revision,
                  outgoing_links: editResult.page.outgoingLinks,
                },
              });
            }

            if (!kind || !title?.trim() || !content?.trim()) {
              return JSON.stringify({
                _summary: '写入 Wiki 页面需要提供 kind、title 与 content',
                stored: false,
                reason: 'invalid_input',
              });
            }

            const sourceRefs: WikiSourceRef[] = [];
            if (scope.bookId) {
              const start = block_start ?? 0;
              sourceRefs.push({
                bookId: scope.bookId,
                ...(scope.bookTitle ? { bookTitle: scope.bookTitle } : {}),
                chapterIndex: chapter_index ?? 0,
                blockStart: start,
                blockEnd: Math.max(start, block_end ?? start),
                ...(quote?.trim() ? { quote: quote.trim() } : {}),
              });
            }

            const result = store.upsertPage({
              slug,
              kind,
              title,
              summary,
              content,
              aliases,
              categoryPath: category_path,
              sourceRefs: sourceRefs.length > 0 ? sourceRefs : undefined,
              reason,
              isPrivate: false,
            });

            if (!result.stored || !result.page) {
              return JSON.stringify({
                _summary: '未能保存 Wiki 页面',
                stored: false,
                reason: result.reason ?? 'invalid_input',
              });
            }

            const actionSummary =
              result.action === 'created'
                ? `已创建 Wiki 页面：${result.page.title} (${result.page.slug})`
                : `已更新 Wiki 页面：${result.page.title} (r${result.page.revision})`;
            host.recordAction(actionSummary);

            return JSON.stringify({
              _summary: actionSummary,
              stored: true,
              action: result.action,
              page: {
                slug: result.page.slug,
                kind: result.page.kind,
                title: result.page.title,
                revision: result.page.revision,
                category_path: result.page.categoryPath,
                outgoing_links: result.page.outgoingLinks,
                source_ref_count: result.page.sourceRefs.length,
              },
            });
          },
          {
            name: 'wiki_write_page',
            description:
              'Create or update a public Personal Library Wiki page (with automatic revision snapshots and slug continuity), or perform exact substring replacement via find_text/replace_text. Never writes private-book content.',
            schema: z.object({
              slug: z
                .string()
                .min(1)
                .max(128)
                .optional()
                .describe('Canonical slug like "concept/first-principles" or "entity/marcus-aurelius"'),
              kind: z
                .enum(WIKI_PAGE_KINDS)
                .optional()
                .describe('Page kind: summary, entity, concept, or theme (required for full upsert)'),
              title: z
                .string()
                .min(1)
                .max(160)
                .optional()
                .describe('Human-readable page title (required for full upsert)'),
              summary: z
                .string()
                .max(600)
                .optional()
                .describe('Concise 1-2 sentence overview'),
              content: z
                .string()
                .min(1)
                .max(24000)
                .optional()
                .describe('Markdown body with optional [[slug|label]] wikilinks (required for full upsert)'),
              aliases: z
                .array(z.string().min(1).max(96))
                .max(24)
                .optional()
                .describe('Alternative names or translations for slug continuity and search'),
              category_path: z
                .array(z.string().min(1).max(64))
                .max(2)
                .optional()
                .describe('Taxonomy category path (max 2 levels)'),
              book_id: z
                .string()
                .optional()
                .describe('Optional public book ID or title for source attribution'),
              chapter_index: z.number().int().min(0).optional(),
              block_start: z.number().int().min(0).optional(),
              block_end: z.number().int().min(0).optional(),
              quote: z.string().max(280).optional(),
              find_text: z
                .string()
                .min(1)
                .optional()
                .describe('Exact substring to replace inside an existing page (requires slug & replace_text)'),
              replace_text: z
                .string()
                .optional()
                .describe('Replacement text for find_text'),
              reason: z
                .string()
                .max(160)
                .optional()
                .describe('Short revision note explaining why this edit was made'),
            }),
          },
        ),
    },
    {
      name: 'wiki_flag_issue',
      label: '标记 Wiki 疑问/冲突',
      privacy: 'public-only',
      riskLevel: 'write-reversible',
      requiresApproval: false,
      category: 'wiki',
      pluginId: LIBRARY_WIKI_PLUGIN_ID,
      create: (host) =>
        host.createTool(
          async ({ slug, kind, description, related_slugs }) => {
            if (isHostActiveContextPrivate(host)) {
              return JSON.stringify({
                _summary: '私密书籍上下文不允许标记个人 Wiki 问题',
                flagged: false,
                reason: 'private_book_excluded',
              });
            }

            const result = store.flagIssue(slug, {
              kind,
              description,
              relatedSlugs: related_slugs,
              isPrivate: false,
            });

            if (!result.flagged || !result.issue || !result.page) {
              return JSON.stringify({
                _summary: '未能标记 Wiki 问题',
                flagged: false,
                reason: result.reason ?? 'invalid_input',
              });
            }

            const summary = `已标记 Wiki [${result.issue.kind}]：${result.page.title}`;
            host.recordAction(summary);
            return JSON.stringify({
              _summary: summary,
              flagged: true,
              slug: result.page.slug,
              issue: result.issue,
            });
          },
          {
            name: 'wiki_flag_issue',
            description:
              'Flag a contradiction, knowledge gap, or needs_review issue on an existing public Personal Library Wiki page for future self-maintenance.',
            schema: z.object({
              slug: z.string().min(1).max(128).describe('Target wiki page slug'),
              kind: z
                .enum(WIKI_ISSUE_KINDS)
                .describe('Issue type: contradiction, gap, or needs_review'),
              description: z
                .string()
                .min(1)
                .max(600)
                .describe('Clear description of the contradiction, gap, or review item'),
              related_slugs: z
                .array(z.string().min(1).max(128))
                .max(12)
                .optional()
                .describe('Optional related wiki page slugs involved in this issue'),
            }),
          },
        ),
    },
    {
      name: 'wiki_list_index',
      label: '浏览 Wiki 目录',
      privacy: 'public-only',
      riskLevel: 'read',
      requiresApproval: false,
      category: 'wiki',
      pluginId: LIBRARY_WIKI_PLUGIN_ID,
      create: (host) =>
        host.createTool(
          async ({ kind, category, book_id, limit }) => {
            const scope = resolvePublicBookForWikiTool(host, store, book_id);
            if (!scope.ok) {
              return JSON.stringify({
                _summary:
                  scope.reason === 'private_book_excluded'
                    ? '私密书籍上下文不允许浏览个人 Wiki 目录'
                    : '未找到对应的公开书籍',
                total: 0,
                entries: [],
                reason: scope.reason,
              });
            }

            const entries = store.listIndex({
              kind,
              category,
              bookId: scope.bookId,
              limit: limit ?? 30,
            });

            return JSON.stringify({
              _summary: `个人 Wiki 目录共 ${entries.length} 篇页面`,
              total: entries.length,
              entries: entries.map((entry) => ({
                slug: entry.slug,
                kind: entry.kind,
                title: entry.title,
                summary: entry.summary,
                category_path: entry.categoryPath,
                book_ids: entry.bookIds,
                outgoing_links: entry.outgoingLinkCount,
                backlinks: entry.backlinkCount,
                open_issues: entry.openIssueCount,
                revision: entry.revision,
              })),
            });
          },
          {
            name: 'wiki_list_index',
            description:
              'List the Personal Library Wiki index (slugs, titles, categories, link counts, and open issues), optionally filtered by kind, category, or public book.',
            schema: z.object({
              kind: z.enum(WIKI_PAGE_KINDS).optional().describe('Optional filter by wiki page kind'),
              category: z
                .string()
                .max(128)
                .optional()
                .describe('Optional category name or prefix (e.g. "Philosophy" or "Philosophy/Stoicism")'),
              book_id: z
                .string()
                .optional()
                .describe('Optional public book ID or title filter'),
              limit: z
                .number()
                .int()
                .min(1)
                .max(100)
                .optional()
                .describe('Maximum index entries to return (default 30)'),
            }),
          },
        ),
    },
  ];
}

/**
 * Microkernel `agent.tools` provider wrapper for Plip's Personal Library Wiki.
 */
export function createLibraryWikiToolProvider(
  store: LibraryWikiStore = defaultLibraryWikiStore,
): LibraryWikiToolProvider {
  return {
    id: LIBRARY_WIKI_TOOL_PROVIDER_ID,
    pluginId: LIBRARY_WIKI_PLUGIN_ID,
    load: <TTool>() => createLibraryWikiAgentToolContributions<TTool>(store),
  };
}
