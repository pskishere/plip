import { useEffect, useMemo, useState, type Ref } from 'react';
import { formatNumber } from '../../../lib/i18n';
import { translate } from '../i18n';
import {
  getRagIndexStats, indexAllBooksForRag, indexBookForRag,
} from '../ragService';
import { localizeNativeError } from '../../../lib/native/localizedErrors';
import type { BookMeta, RagIndexStats } from '../../../types/book';
import { ChevronDown, Database, RefreshCw } from '../../../components/icons/IconfontIcons';
import { SettingsModule } from '../../../components/profile/SettingsModule';

export function KnowledgeBaseSettings({ books, ref }: { books: BookMeta[]; ref?: Ref<HTMLElement> }) {
  const visibleBookIds = useMemo(() => new Set(books.filter(book => !book.isPrivate).map(book => book.id)), [books]);
  const [feedback, showFeedback] = useState('');
  const [error, setErrorBanner] = useState('');
  const [ragStats, setRagStats] = useState<RagIndexStats | null>(null);
  const [rebuilding, setRebuilding] = useState<'all' | { bookId: string } | null>(null);
  // The list of the books is open by default: it is the part that says what
  // the knowledge base holds, and a list that hides it makes the page look
  // empty.
  const [showDetails, setShowDetails] = useState(true);
  const indexedRows = ragStats?.books.filter(book => visibleBookIds.has(book.bookId)) ?? [];
  const indexedCount = indexedRows.filter(book => book.indexed).length;
  const totalChunks = indexedRows.reduce((sum, book) => sum + book.chunkCount, 0);
  const actionClass = 'inline-flex min-h-[1.875rem] shrink-0 items-center justify-center gap-1.5 rounded-lg px-2.5 text-xs font-medium transition-colors enabled:cursor-pointer disabled:opacity-55';

  useEffect(() => {
    let active = true;
    void getRagIndexStats().then(stats => { if (active) setRagStats(stats); }).catch(() => {});
    return () => { active = false; };
  }, [visibleBookIds]);

  const handleRebuildAllIndex = async () => {
    setErrorBanner('');
    showFeedback('');
    setRebuilding('all');
    try {
      const stats = await indexAllBooksForRag(false);
      setRagStats(stats);
      const visibleChunks = stats.books.reduce((sum, book) => visibleBookIds.has(book.bookId) ? sum + book.chunkCount : sum, 0);
      showFeedback(translate("已重新整理 {totalChunks} 段内容", { totalChunks: formatNumber(visibleChunks) }));
    } catch (err) {
      setErrorBanner(translate("重新整理失败：{message}", { message: localizeNativeError(err) }));
    } finally {
      setRebuilding(null);
    }
  };

  const handleReindexOneBook = async (bookId: string, title: string) => {
    setErrorBanner('');
    showFeedback('');
    setRebuilding({ bookId });
    try {
      const chunks = await indexBookForRag(bookId);
      setRagStats(await getRagIndexStats());
      showFeedback(translate("《{title}》已重新整理 {chunks} 段内容", { title, chunks: formatNumber(chunks) }));
    } catch (err) {
      setErrorBanner(translate("整理失败：{message}", { message: localizeNativeError(err) }));
    } finally {
      setRebuilding(null);
    }
  };

  return (
    <SettingsModule icon={Database} label={translate("知识库")} titleId="profile-knowledge-title" ref={ref}
      className="scroll-mt-3 outline-none"
      action={(
        <button type="button" onClick={handleRebuildAllIndex}
          disabled={rebuilding !== null || visibleBookIds.size === 0} aria-busy={rebuilding === 'all' || undefined}
          className={`${actionClass} bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] enabled:hover:bg-[var(--plip-surface-hover)]`}>
          <RefreshCw aria-hidden="true" className={`size-3.5 ${rebuilding === 'all' ? 'motion-safe:animate-spin' : ''}`} />
          {translate(rebuilding === 'all' ? "重建中…" : "重建全库")}
        </button>
      )}>
      <dl className="grid grid-cols-3 gap-2 rounded-xl bg-[var(--plip-surface-muted)]/65 px-3 py-2.5 leading-tight">
        <div className="min-w-0">
          <dt className="text-[11px] text-[var(--plip-ink-soft)]">{translate("已整理")}</dt>
          <dd className="mt-1 text-sm font-semibold tabular-nums">
            {translate("{indexed}/{total} 本", { indexed: formatNumber(indexedCount), total: formatNumber(visibleBookIds.size) })}
          </dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[11px] text-[var(--plip-ink-soft)]">{translate("内容段落")}</dt>
          <dd className="mt-1 text-sm font-semibold tabular-nums text-[var(--plip-accent)]">{formatNumber(totalChunks)}</dd>
        </div>
        <div className="min-w-0">
          <dt className="text-[11px] text-[var(--plip-ink-soft)]">{translate("搜索方式")}</dt>
          <dd className="mt-1 text-xs font-semibold leading-[1.46]">{translate("本地关键词搜索")}</dd>
        </div>
      </dl>

      {error && <p role="alert" className="text-xs wrap-anywhere text-[var(--plip-danger)]">{error}</p>}
      {feedback && <p role="status" className="text-xs wrap-anywhere text-[var(--plip-ink-soft)]">{feedback}</p>}
      {ragStats && visibleBookIds.size === 0 && (
        <p className="text-xs text-[var(--plip-ink-soft)]">{translate("书架上暂无可读取的书籍")}</p>
      )}
      {indexedRows.length > 0 && (
        <div className="min-w-0 space-y-1.5">
          <button
            type="button"
            id="profile-knowledge-books"
            aria-expanded={showDetails}
            aria-controls="profile-knowledge-books-list"
            onClick={() => setShowDetails((value) => !value)}
            className="flex min-h-[1.875rem] w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 text-xs font-semibold text-[var(--plip-ink)] hover:bg-[var(--plip-surface-muted)]/60 transition-colors"
          >
            <span className="inline-flex items-center gap-1.5">
              <span>{translate("书籍整理明细")}</span>
              <span className="font-normal tabular-nums text-[var(--plip-ink-muted)]">({formatNumber(indexedRows.length)})</span>
            </span>
            <ChevronDown
              aria-hidden="true"
              className={`size-3.5 text-[var(--plip-ink-soft)] transition-transform motion-reduce:transition-none ${showDetails ? 'rotate-180' : ''}`}
            />
          </button>
          {showDetails && (
            <ul id="profile-knowledge-books-list" aria-labelledby="profile-knowledge-books" className="space-y-1.5">
              {indexedRows.map(book => {
                const isRebuilding = rebuilding !== null && rebuilding !== 'all' && rebuilding.bookId === book.bookId;
                return (
                  <li key={book.bookId} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 rounded-lg bg-[var(--plip-surface-muted)]/45 px-2.5 py-1.5">
                    <div className="min-w-0 space-y-0.5">
                      <p title={book.bookTitle} className="line-clamp-2 wrap-anywhere text-xs font-medium">{book.bookTitle}</p>
                      <p className="text-[11px] tabular-nums text-[var(--plip-ink-soft)]">
                        {translate("{chunks} 段", { chunks: formatNumber(book.chunkCount) })}
                      </p>
                    </div>
                    <button type="button" onClick={() => handleReindexOneBook(book.bookId, book.bookTitle)}
                      disabled={rebuilding !== null} aria-busy={isRebuilding || undefined}
                      aria-label={translate("重建《{title}》索引", { title: book.bookTitle })}
                      className={`${actionClass} text-[var(--plip-ink-soft)] enabled:hover:bg-[var(--plip-surface-hover)] enabled:hover:text-[var(--plip-accent)]`}>
                      {translate(isRebuilding ? "重建中…" : "重建")}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </SettingsModule>
  );
}
