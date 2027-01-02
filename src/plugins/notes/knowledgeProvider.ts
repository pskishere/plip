import {
  getPublicAnnotationsForKnowledge,
  type KnowledgeProviderContribution,
  type KnowledgeQuery,
  type KnowledgeSnippet,
} from '../../core/plugins/hostSdk';
import { translate } from './i18n';

export const NOTES_KNOWLEDGE_PROVIDER_ID = 'notes.annotations';

const DEFAULT_KNOWLEDGE_LIMIT = 8;

function tokenizeQuery(raw: string): { normalized: string; tokens: string[] } {
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return { normalized: '', tokens: [] };

  const tokens = new Set<string>();
  for (const match of normalized.match(/[a-z0-9]{2,}/g) ?? []) {
    tokens.add(match);
  }
  for (const run of normalized.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]+/g) ?? []) {
    if (run.length === 1) {
      tokens.add(run);
    } else {
      for (let i = 0; i < run.length - 1; i += 1) {
        tokens.add(run.slice(i, i + 2));
      }
    }
  }
  if (tokens.size === 0) {
    for (const part of normalized.split(/\s+/).filter(Boolean)) {
      tokens.add(part);
    }
  }

  return { normalized, tokens: [...tokens] };
}

function scoreAnnotationMatch(
  normalizedQuery: string,
  tokens: ReadonlyArray<string>,
  quoteLower: string,
  thoughtsLower: string,
  chapterLower: string,
): number {
  let score = 0;

  if (normalizedQuery.length >= 2) {
    if (thoughtsLower.includes(normalizedQuery)) score += 6;
    if (quoteLower.includes(normalizedQuery)) score += 5;
    if (chapterLower.includes(normalizedQuery)) score += 2;
  }

  for (const token of tokens) {
    const weight = token.length >= 3 ? 2 : 1.2;
    if (thoughtsLower.includes(token)) score += weight * 1.4;
    if (quoteLower.includes(token)) score += weight * 1.2;
    if (chapterLower.includes(token)) score += weight * 0.6;
  }

  return Math.round(score * 1000) / 1000;
}

/**
 * First-party `knowledge.provider` contribution for Plip Notes (`notes.annotations`).
 * Strictly `public-only`: private-context queries return immediately and underlying reads
 * go through `@plip-host/sdk`'s `getPublicAnnotationsForKnowledge`, which excludes private books.
 */
export function createNotesKnowledgeProvider(): Omit<KnowledgeProviderContribution, 'pluginId'> {
  return {
    id: NOTES_KNOWLEDGE_PROVIDER_ID,
    label: () => translate('想法与划线'),
    order: 20,
    privacy: 'public-only',
    async search(query: KnowledgeQuery): Promise<ReadonlyArray<KnowledgeSnippet>> {
      if (query.isPrivateContext === true || query.signal?.aborted) {
        return [];
      }

      const rawLimit = query.limit ?? DEFAULT_KNOWLEDGE_LIMIT;
      const limit = Number.isFinite(rawLimit)
        ? Math.max(0, Math.floor(rawLimit))
        : DEFAULT_KNOWLEDGE_LIMIT;
      if (limit === 0) return [];

      const { normalized, tokens } = tokenizeQuery(query.query ?? '');
      if (!normalized || tokens.length === 0) return [];

      const entries = await getPublicAnnotationsForKnowledge(query.bookIds);
      if (query.signal?.aborted || entries.length === 0) return [];

      const scored: Array<{
        score: number;
        updatedAt: number;
        snippet: KnowledgeSnippet;
      }> = [];

      for (const { annotation, bookTitle } of entries) {
        const quote = (annotation.quote || '').trim();
        const thoughtsText = annotation.thoughts
          .map((thought) => thought.content.trim())
          .filter(Boolean)
          .join('\n');
        const chapterTitle = (annotation.chapterTitle || '').trim();

        const score = scoreAnnotationMatch(
          normalized,
          tokens,
          quote.toLowerCase(),
          thoughtsText.toLowerCase(),
          chapterTitle.toLowerCase(),
        );
        if (score <= 0) continue;

        const safeBookTitle = bookTitle.trim() || translate('未知书籍');
        const title = chapterTitle ? `${safeBookTitle} · ${chapterTitle}` : safeBookTitle;
        const contentParts: string[] = [];
        if (quote) {
          contentParts.push(`${translate('原文')}: ${quote}`);
        }
        if (thoughtsText) {
          contentParts.push(thoughtsText);
        }
        const content = contentParts.join('\n\n') || chapterTitle || safeBookTitle;

        scored.push({
          score,
          updatedAt: annotation.updatedAt,
          snippet: {
            id: annotation.id,
            providerId: NOTES_KNOWLEDGE_PROVIDER_ID,
            kind: 'note',
            title,
            content,
            bookId: annotation.bookId,
            bookTitle: safeBookTitle,
            chapterIndex: annotation.chapterIndex,
            ...(chapterTitle ? { chapterTitle } : {}),
            score,
            metadata: {
              blockIndex: annotation.blockIndex,
              startOffset: annotation.startOffset,
              endOffset: annotation.endOffset,
              thoughtCount: annotation.thoughts.length,
              updatedAt: annotation.updatedAt,
            },
          },
        });
      }

      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return b.updatedAt - a.updatedAt;
      });

      return scored.slice(0, limit).map((item) => item.snippet);
    },
  };
}
