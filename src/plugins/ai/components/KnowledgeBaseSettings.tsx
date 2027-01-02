import { useEffect, useMemo, useRef, useState, type Ref } from 'react';
import {
  BookCover,
  Button,
  Check,
  ChevronDown,
  Copy,
  Database,
  DEFAULT_AI_SETTINGS,
  formatNumber,
  getAiSettings,
  localizeNativeError,
  RefreshCw,
  SettingsModule,
  Sparkles,
  useLocale,
  X,
  type Locale,
} from '../../../core/plugins/hostSdk';
import {
  getLocalEmbedStatus,
  isLocalEmbedSupported,
  type LocalEmbedStatus,
} from '../../../core/plugins/hostAiSdk';
import { translate } from '../i18n';
import {
  getRagIndexStats,
  indexAllBookEmbeddings,
  indexAllBooksForRag,
  indexBookForRag,
  isRealtimeRagFallback,
} from '../ragService';
import type {
  AiSettings,
  BookMeta,
  RagIndexStats,
} from '../../../types/book';

type LocalizedCopy = {
  'zh-CN': string;
  'zh-TW': string;
  en: string;
  ja: string;
};

function pickText(locale: Locale, copy: LocalizedCopy): string {
  switch (locale) {
    case 'zh-CN':
      return copy['zh-CN'];
    case 'zh-TW':
      return copy['zh-TW'];
    case 'en':
      return copy.en;
    case 'ja':
      return copy.ja;
    default: {
      const lower = locale.toLowerCase();
      if (lower.startsWith('zh-hant') || lower.startsWith('zh-tw') || lower.startsWith('zh-hk')) {
        return copy['zh-TW'];
      }
      if (lower.startsWith('zh')) return copy['zh-CN'];
      if (lower.startsWith('ja')) return copy.ja;
      return copy.en;
    }
  }
}

function interpolate(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (match, key) => String(values[key] ?? match));
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

export function KnowledgeBaseSettings({ books, ref }: { books: BookMeta[]; ref?: Ref<HTMLElement> }) {
  const locale = useLocale();
  const visibleBooks = useMemo(() => books.filter(book => !book.isPrivate), [books]);
  const visibleBookIds = useMemo(() => new Set(visibleBooks.map(book => book.id)), [visibleBooks]);
  const visibleBookById = useMemo(() => new Map(visibleBooks.map(book => [book.id, book])), [visibleBooks]);
  const isRealtimeMode = isRealtimeRagFallback();
  const supportsLocalEmbed = !isRealtimeMode && isLocalEmbedSupported();
  const [feedback, showFeedback] = useState('');
  const [error, setErrorBanner] = useState('');
  const [ragStats, setRagStats] = useState<RagIndexStats | null>(null);
  const [localEmbedStatus, setLocalEmbedStatus] = useState<LocalEmbedStatus | null>(null);
  const [rebuilding, setRebuilding] = useState<'all' | { bookId: string } | null>(null);
  const [embeddingProgress, setEmbeddingProgress] = useState<{ done: number; total: number } | null>(null);
  const embedAbortRef = useRef<AbortController | null>(null);
  // The list of the books is open by default: it is the part that says what
  // the knowledge base holds, and a list that hides it makes the page look
  // empty.
  const [showDetails, setShowDetails] = useState(true);
  const [showEmbedSetup, setShowEmbedSetup] = useState(false);
  const [copiedModelsDir, setCopiedModelsDir] = useState(false);
  const copyResetTimerRef = useRef<number | null>(null);

  const handleCopyModelsDir = async (dir: string) => {
    try {
      await navigator.clipboard.writeText(dir);
      setCopiedModelsDir(true);
      if (copyResetTimerRef.current !== null) window.clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = window.setTimeout(() => setCopiedModelsDir(false), 1800);
    } catch {
      /* ignore clipboard failure */
    }
  };

  const indexedRows = useMemo(
    () => ragStats?.books.filter(book => visibleBookIds.has(book.bookId)) ?? [],
    [ragStats, visibleBookIds],
  );
  const indexedRowById = useMemo(
    () => new Map(indexedRows.map(row => [row.bookId, row])),
    [indexedRows],
  );
  const indexedCount = indexedRows.filter(book => book.indexed).length;
  const totalChunks = indexedRows.reduce((sum, book) => sum + book.chunkCount, 0);
  const totalVectors = indexedRows.reduce((sum, book) => sum + book.vectorCount, 0);
  const activeLocalEmbedModel =
    localEmbedStatus?.activeModel
    || localEmbedStatus?.selectedModel
    || localEmbedStatus?.availableModels[0]
    || '';

  useEffect(() => {
    let active = true;
    void getRagIndexStats().then(stats => { if (active) setRagStats(stats); }).catch(() => {});
    return () => { active = false; };
  }, [isRealtimeMode, visibleBookIds]);

  useEffect(() => {
    if (!supportsLocalEmbed) return;
    let active = true;
    void getLocalEmbedStatus()
      .then(status => { if (active) setLocalEmbedStatus(status); })
      .catch(() => {});
    return () => { active = false; };
  }, [supportsLocalEmbed]);

  useEffect(() => () => {
    embedAbortRef.current?.abort();
    if (copyResetTimerRef.current !== null) window.clearTimeout(copyResetTimerRef.current);
  }, []);

  const handleRebuildAllIndex = async () => {
    if (isRealtimeMode || embeddingProgress !== null) return;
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
    if (isRealtimeMode || embeddingProgress !== null) return;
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

  const handleCancelLocalEmbeddings = () => {
    embedAbortRef.current?.abort();
  };

  const handleBuildLocalEmbeddings = async () => {
    if (!supportsLocalEmbed || !localEmbedStatus?.ready || embeddingProgress !== null || rebuilding !== null) {
      return;
    }
    if (visibleBooks.length === 0) return;

    setErrorBanner('');
    showFeedback('');
    const controller = new AbortController();
    embedAbortRef.current = controller;
    setEmbeddingProgress({ done: 0, total: Math.max(0, totalChunks - totalVectors) });

    try {
      // Ensure visible books have text chunks before embedding (never touching private books).
      const currentStats = await getRagIndexStats();
      const rowByBookId = new Map(currentStats.books.map(row => [row.bookId, row]));
      for (const book of visibleBooks) {
        controller.signal.throwIfAborted();
        const row = rowByBookId.get(book.id);
        if (!row || !row.indexed) {
          await indexBookForRag(book.id);
        }
      }

      const baseAiSettings = await getAiSettings().catch(() => DEFAULT_AI_SETTINGS);
      const localEmbedSettings: AiSettings = {
        ...baseAiSettings,
        embeddingEnabled: true,
        embeddingPreset: 'local-gguf',
        embeddingModel: activeLocalEmbedModel,
      };

      const result = await indexAllBookEmbeddings(
        visibleBooks.map(book => book.id),
        localEmbedSettings,
        {
          signal: controller.signal,
          batchSize: 16,
          onProgress: (done, total) => {
            setEmbeddingProgress({ done, total });
          },
        },
      );

      const [nextStats, nextStatus] = await Promise.all([
        getRagIndexStats(),
        getLocalEmbedStatus().catch(() => localEmbedStatus),
      ]);
      setRagStats(nextStats);
      if (nextStatus) setLocalEmbedStatus(nextStatus);

      if (result.embeddedChunks > 0) {
        const modelLabel = result.modelName || activeLocalEmbedModel || 'local-gguf';
        showFeedback(
          interpolate(
            pickText(locale, {
              'zh-CN': '已为 {count} 段内容生成离线向量（{model}）',
              'zh-TW': '已為 {count} 段內容產生離線向量（{model}）',
              en: 'Generated offline vectors for {count} passages ({model})',
              ja: '{count} 件の段落にオフラインベクトルを生成しました（{model}）',
            }),
            { count: formatNumber(result.embeddedChunks), model: modelLabel },
          ),
        );
      } else {
        showFeedback(
          pickText(locale, {
            'zh-CN': '所有可见段落均已拥有最新离线向量',
            'zh-TW': '所有可見段落均已擁有最新離線向量',
            en: 'All visible passages already have up-to-date offline vectors',
            ja: '表示中のすべての段落は最新のオフラインベクトルを保持しています',
          }),
        );
      }
    } catch (err) {
      const nextStats = await getRagIndexStats().catch(() => null);
      if (nextStats) setRagStats(nextStats);
      if (controller.signal.aborted || isAbortError(err)) {
        showFeedback(
          pickText(locale, {
            'zh-CN': '已取消离线向量生成，已完成的向量进度已保留',
            'zh-TW': '已取消離線向量產生，已完成的向量進度已保留',
            en: 'Offline vector generation cancelled; completed progress was saved',
            ja: 'オフラインベクトル生成を中止しました（完了分は保存済みです）',
          }),
        );
      } else {
        setErrorBanner(
          interpolate(
            pickText(locale, {
              'zh-CN': '离线向量生成失败：{message}',
              'zh-TW': '離線向量產生失敗：{message}',
              en: 'Offline vector generation failed: {message}',
              ja: 'オフラインベクトルの生成に失敗しました：{message}',
            }),
            { message: localizeNativeError(err) },
          ),
        );
      }
    } finally {
      if (embedAbortRef.current === controller) {
        embedAbortRef.current = null;
      }
      setEmbeddingProgress(null);
    }
  };

  const coveragePercent = visibleBookIds.size > 0
    ? Math.min(100, Math.round((indexedCount / visibleBookIds.size) * 100))
    : 0;
  const vectorCoveragePercent = totalChunks > 0
    ? Math.min(100, Math.round((totalVectors / totalChunks) * 100))
    : 0;
  const embeddingPercent = embeddingProgress && embeddingProgress.total > 0
    ? Math.min(100, Math.round((embeddingProgress.done / embeddingProgress.total) * 100))
    : 0;
  const isBusy = rebuilding !== null || embeddingProgress !== null;

  const localEmbedHint = localEmbedStatus
    ? !localEmbedStatus.runtimeReady && !localEmbedStatus.modelReady
      ? pickText(locale, {
          'zh-CN': '先安装本地翻译，再将 .gguf 向量模型放入 local-embed/。',
          'zh-TW': '先安裝本機翻譯，再將 .gguf 向量模型放入 local-embed/。',
          en: 'Install Local Translation, then add a .gguf embedding model to local-embed/.',
          ja: 'ローカル翻訳を導入し、local-embed/ に .gguf モデルを配置してください。',
        })
      : !localEmbedStatus.runtimeReady
      ? pickText(locale, {
          'zh-CN': '已检测到模型，请安装本地翻译以提供运行时。',
          'zh-TW': '已偵測到模型，請安裝本機翻譯以提供執行環境。',
          en: 'Model detected. Install Local Translation for the runtime.',
          ja: 'モデルを検出しました。ローカル翻訳を導入してください。',
        })
      : pickText(locale, {
          'zh-CN': '将 .gguf 向量模型放入 local-embed/ 即可启用。',
          'zh-TW': '將 .gguf 向量模型放入 local-embed/ 即可啟用。',
          en: 'Place a .gguf embedding model in local-embed/ to enable.',
          ja: 'local-embed/ に .gguf モデルを配置すると有効になります。',
        })
    : '';

  return (
    <SettingsModule
      icon={Database}
      label={translate("知识库")}
      titleId="profile-knowledge-title"
      ref={ref}
      className="scroll-mt-3 outline-none"
      action={isRealtimeMode ? undefined : (
        <Button variant="soft" size="sm" onClick={handleRebuildAllIndex}
          disabled={isBusy || visibleBookIds.size === 0} aria-busy={rebuilding === 'all' || undefined}>
          <RefreshCw aria-hidden="true" className={`size-3.5 ${rebuilding === 'all' ? 'motion-safe:animate-spin' : ''}`} />
          {translate(rebuilding === 'all' ? "重建中…" : "重建全库")}
        </Button>
      )}
    >
      {isRealtimeMode ? (
        <>
          <div className="space-y-3">
            <dl className="plip-set-metrics" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
              <div className="min-w-0">
                <dd className="plip-set-metric-num text-[var(--plip-accent)]">
                  {translate("{count} 本", { count: formatNumber(visibleBooks.length) })}
                </dd>
                <dt className="plip-set-metric-lbl">{translate("可检索书籍")}</dt>
              </div>
              <div className="min-w-0">
                <dd className="plip-set-metric-num">
                  {formatNumber(totalChunks)}
                </dd>
                <dt className="plip-set-metric-lbl">
                  {pickText(locale, {
                    'zh-CN': '已缓存段落',
                    'zh-TW': '已快取段落',
                    en: 'Cached chunks',
                    ja: 'キャッシュ段落',
                  })}
                </dt>
              </div>
            </dl>
            <div className="plip-set-row pt-0.5" data-nowrap="true">
              <span className="plip-set-subhead min-w-0 truncate">{translate("搜索方式")}</span>
              <span className="text-xs font-medium text-[var(--plip-ink-soft)]">
                {pickText(locale, {
                  'zh-CN': '本地索引 (Orama)',
                  'zh-TW': '本機索引 (Orama)',
                  en: 'Local index (Orama)',
                  ja: 'ローカル索引 (Orama)',
                })}
              </span>
            </div>
          </div>
          {visibleBooks.length === 0 && (
            <p className="text-xs text-[var(--plip-ink-muted)]">{translate("书架上暂无可读取的书籍")}</p>
          )}
          {visibleBooks.length > 0 && (
            <div className="min-w-0 space-y-1 pt-1">
              <button
                type="button"
                id="profile-knowledge-books"
                aria-expanded={showDetails}
                aria-controls="profile-knowledge-books-list"
                onClick={() => setShowDetails((value) => !value)}
                className="plip-collapse-trigger group min-h-8"
              >
                <span className="inline-flex min-w-0 items-baseline gap-1.5">
                  <span className="plip-set-subhead">
                    {pickText(locale, {
                      'zh-CN': '书籍索引',
                      'zh-TW': '書籍索引',
                      en: 'Indexed books',
                      ja: '索引対象書籍',
                    })}
                  </span>
                  <span className="text-[11px] font-normal tabular-nums text-[var(--plip-ink-muted)]">
                    {indexedCount > 0 ? `${formatNumber(indexedCount)}/${formatNumber(visibleBooks.length)}` : formatNumber(visibleBooks.length)}
                  </span>
                </span>
                <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-medium leading-[1.35] text-[var(--plip-ink-soft)] transition-colors group-hover:text-[var(--plip-ink)]">
                  <span>{translate(showDetails ? '收起' : '展开')}</span>
                  <span className="plip-collapse-chev" aria-hidden="true">
                    <ChevronDown className="size-3.5" />
                  </span>
                </span>
              </button>
              <div
                id="profile-knowledge-books-list"
                data-open={showDetails ? 'true' : undefined}
                inert={!showDetails || undefined}
                className="plip-collapse-body"
              >
                <div className="plip-collapse-inner">
                  <ul
                    aria-labelledby="profile-knowledge-books"
                    className="plip-set-list pt-1.5"
                    data-dividers="true"
                    data-inset="cover"
                  >
                    {visibleBooks.map(book => {
                      const row = indexedRowById.get(book.id);
                      const isCached = Boolean(row?.indexed);
                      return (
                        <li key={book.id} className="flex min-w-0 items-center gap-3">
                          <BookCover
                            size="thumb"
                            book={book}
                            className="shrink-0 overflow-hidden rounded-[5px]"
                          />
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <p title={book.title} className="truncate text-[13px] font-medium leading-snug text-[var(--plip-ink)]">
                              {book.title}
                            </p>
                            <p className="truncate text-[11.5px] leading-tight tabular-nums text-[var(--plip-ink-muted)]">
                              {isCached && row && row.chunkCount > 0
                                ? translate("{chunks} 段", { chunks: formatNumber(row.chunkCount) })
                                : translate("{count} 章", { count: formatNumber(book.totalChapters) })}
                            </p>
                          </div>
                          <span
                            className="plip-set-dot shrink-0"
                            data-state={isCached ? 'ok' : 'idle'}
                          >
                            {isCached
                              ? pickText(locale, {
                                  'zh-CN': '已索引',
                                  'zh-TW': '已索引',
                                  en: 'Indexed',
                                  ja: '索引済み',
                                })
                              : pickText(locale, {
                                  'zh-CN': '按需',
                                  'zh-TW': '按需',
                                  en: 'On-demand',
                                  ja: 'オンデマンド',
                                })}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </div>
            </div>
          )}
        </>
      ) : (
        <>
          <div className="space-y-3">
            <dl className="plip-set-metrics" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }}>
              <div className="min-w-0">
                <dd className="plip-set-metric-num">
                  {translate("{indexed}/{total} 本", { indexed: formatNumber(indexedCount), total: formatNumber(visibleBookIds.size) })}
                </dd>
                <dt className="plip-set-metric-lbl">{translate("已整理")}</dt>
              </div>
              <div className="min-w-0">
                <dd className="plip-set-metric-num text-[var(--plip-accent)]">{formatNumber(totalChunks)}</dd>
                <dt className="plip-set-metric-lbl">{translate("内容段落")}</dt>
              </div>
            </dl>
            {visibleBookIds.size > 0 && (coveragePercent < 100 || rebuilding !== null) && (
              <div className="plip-set-prog">
                <span style={{ width: `${coveragePercent}%`, background: 'var(--plip-accent)' }} />
              </div>
            )}
            <div className="plip-set-list pt-0.5">
              <div className="plip-set-row" data-nowrap="true">
                <span className="plip-set-subhead min-w-0 truncate">{translate("搜索方式")}</span>
                <span className="text-[12px] font-medium text-[var(--plip-ink-soft)]">
                  {totalVectors > 0
                    ? pickText(locale, {
                        'zh-CN': '本地混合检索',
                        'zh-TW': '本機混合檢索',
                        en: 'Local hybrid search',
                        ja: 'ローカルハイブリッド検索',
                      })
                    : translate("本地关键词搜索")}
                </span>
              </div>

              {supportsLocalEmbed && localEmbedStatus && (
                localEmbedStatus.ready ? (
                  <div className="space-y-2">
                    <div className="plip-set-row" data-nowrap="true">
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="plip-set-subhead min-w-0 truncate">
                          {pickText(locale, {
                            'zh-CN': '本地离线向量',
                            'zh-TW': '本機離線向量',
                            en: 'Local offline vectors',
                            ja: 'ローカルオフラインベクトル',
                          })}
                        </span>
                        <span
                          className="plip-set-dot"
                          data-state={embeddingProgress ? 'busy' : 'ok'}
                        >
                          {embeddingProgress
                            ? pickText(locale, {
                                'zh-CN': '生成中…',
                                'zh-TW': '產生中…',
                                en: 'Indexing…',
                                ja: '生成中…',
                              })
                            : pickText(locale, {
                                'zh-CN': '已就绪',
                                'zh-TW': '已就緒',
                                en: 'Ready',
                                ja: '準備完了',
                              })}
                        </span>
                      </div>

                      {embeddingProgress ? (
                        <Button
                          variant="quiet"
                          size="xs"
                          onClick={handleCancelLocalEmbeddings}
                        >
                          <X aria-hidden="true" className="size-3" />
                          {translate("取消")}
                        </Button>
                      ) : (
                        <Button
                          variant="soft"
                          size="xs"
                          onClick={handleBuildLocalEmbeddings}
                          disabled={isBusy || visibleBooks.length === 0}
                        >
                          <Sparkles aria-hidden="true" className="size-3" />
                          {pickText(locale, {
                            'zh-CN': '生成向量',
                            'zh-TW': '產生向量',
                            en: 'Generate',
                            ja: '生成',
                          })}
                        </Button>
                      )}
                    </div>

                    {(embeddingProgress || totalVectors > 0) && (
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-[11.5px] text-[var(--plip-ink-muted)]">
                          <span
                            title={activeLocalEmbedModel}
                            className="min-w-0 truncate font-mono text-[11px] text-[var(--plip-ink-soft)]"
                          >
                            {activeLocalEmbedModel || 'local-gguf'}
                          </span>
                          <span className="shrink-0 tabular-nums">
                            {embeddingProgress
                              ? `${formatNumber(embeddingProgress.done)} / ${formatNumber(embeddingProgress.total)}`
                              : `${formatNumber(totalVectors)} / ${formatNumber(totalChunks)}`}
                          </span>
                        </div>
                        <div className="plip-set-prog">
                          <span
                            style={{
                              width: `${embeddingProgress ? embeddingPercent : vectorCoveragePercent}%`,
                              background: embeddingProgress ? 'var(--plip-accent)' : 'var(--plip-success)',
                            }}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="min-w-0">
                    <button
                      type="button"
                      aria-expanded={showEmbedSetup}
                      aria-controls="profile-knowledge-embed-setup"
                      onClick={() => setShowEmbedSetup((value) => !value)}
                      className="plip-collapse-trigger group min-h-7"
                    >
                      <span className="plip-set-subhead">
                        {pickText(locale, {
                          'zh-CN': '本地离线向量',
                          'zh-TW': '本機離線向量',
                          en: 'Local offline vectors',
                          ja: 'ローカルオフラインベクトル',
                        })}
                      </span>
                      <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-medium text-[var(--plip-ink-muted)] transition-colors group-hover:text-[var(--plip-ink-soft)]">
                        <span>
                          {pickText(locale, {
                            'zh-CN': '未配置',
                            'zh-TW': '未設定',
                            en: 'Not set up',
                            ja: '未設定',
                          })}
                        </span>
                        <span className="plip-collapse-chev" aria-hidden="true">
                          <ChevronDown className="size-3.5" />
                        </span>
                      </span>
                    </button>
                    <div
                      id="profile-knowledge-embed-setup"
                      data-open={showEmbedSetup ? 'true' : undefined}
                      inert={!showEmbedSetup || undefined}
                      className="plip-collapse-body"
                    >
                      <div className="plip-collapse-inner">
                        <div className="space-y-1.5 pt-1.5 text-[11.5px] leading-relaxed text-[var(--plip-ink-muted)]">
                          <p>{localEmbedHint}</p>
                          {localEmbedStatus.modelsDir && (
                            <div className="flex min-w-0 items-center justify-between gap-2">
                              <span
                                title={localEmbedStatus.modelsDir}
                                className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--plip-ink-soft)]"
                              >
                                {localEmbedStatus.modelsDir}
                              </span>
                              <button
                                type="button"
                                onClick={() => void handleCopyModelsDir(localEmbedStatus.modelsDir!)}
                                className="plip-inline-act plip-nav-hit relative inline-flex shrink-0 items-center gap-1 text-[11.5px]"
                                data-tone="primary"
                              >
                                {copiedModelsDir ? (
                                  <Check className="size-3" aria-hidden="true" />
                                ) : (
                                  <Copy className="size-3" aria-hidden="true" />
                                )}
                                <span>
                                  {copiedModelsDir
                                    ? pickText(locale, { 'zh-CN': '已复制', 'zh-TW': '已複製', en: 'Copied', ja: 'コピー済み' })
                                    : pickText(locale, { 'zh-CN': '复制路径', 'zh-TW': '複製路徑', en: 'Copy path', ja: 'パスをコピー' })}
                                </span>
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                )
              )}
            </div>
          </div>

          {error && <p role="alert" className="text-xs wrap-anywhere text-[var(--plip-danger)]">{error}</p>}
          {feedback && <p role="status" className="text-xs wrap-anywhere text-[var(--plip-success-ink)]">{feedback}</p>}
          {ragStats && visibleBookIds.size === 0 && (
            <p className="text-xs text-[var(--plip-ink-muted)]">{translate("书架上暂无可读取的书籍")}</p>
          )}
          {indexedRows.length > 0 && (
            <div className="min-w-0 space-y-1 pt-0.5">
              <button
                type="button"
                id="profile-knowledge-books"
                aria-expanded={showDetails}
                aria-controls="profile-knowledge-books-list"
                onClick={() => setShowDetails((value) => !value)}
                className="plip-collapse-trigger group min-h-8"
              >
                <span className="inline-flex min-w-0 items-baseline gap-1.5">
                  <span className="plip-set-subhead">{translate("书籍整理明细")}</span>
                  <span className="text-[11px] font-normal tabular-nums text-[var(--plip-ink-muted)]">{formatNumber(indexedRows.length)}</span>
                </span>
                <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-medium leading-[1.35] text-[var(--plip-ink-soft)] transition-colors group-hover:text-[var(--plip-ink)]">
                  <span>{translate(showDetails ? '收起' : '展开')}</span>
                  <span className="plip-collapse-chev" aria-hidden="true">
                    <ChevronDown className="size-3.5" />
                  </span>
                </span>
              </button>
              <div
                id="profile-knowledge-books-list"
                data-open={showDetails ? 'true' : undefined}
                inert={!showDetails || undefined}
                className="plip-collapse-body"
              >
                <div className="plip-collapse-inner">
                  <ul
                    aria-labelledby="profile-knowledge-books"
                    className="plip-set-list pt-1.5"
                    data-dividers="true"
                    data-inset="cover"
                  >
                    {indexedRows.map(book => {
                      const meta = visibleBookById.get(book.bookId);
                      const isRebuilding = rebuilding !== null && rebuilding !== 'all' && rebuilding.bookId === book.bookId;
                      return (
                        <li key={book.bookId} className="flex min-w-0 items-center gap-3">
                          <BookCover
                            size="thumb"
                            book={meta ?? { id: book.bookId, title: book.bookTitle, author: '', format: 'epub', coverTheme: '' }}
                            className="shrink-0 overflow-hidden rounded-[5px]"
                          />
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <p title={book.bookTitle} className="truncate text-[13px] font-medium leading-snug text-[var(--plip-ink)]">
                              {book.bookTitle}
                            </p>
                            <p className="flex items-center gap-1.5 truncate text-[11.5px] leading-tight tabular-nums text-[var(--plip-ink-muted)]">
                              {isRebuilding ? (
                                <span className="text-[var(--plip-accent)]">{translate("重建中…")}</span>
                              ) : (
                                <span>{translate("{chunks} 段", { chunks: formatNumber(book.chunkCount) })}</span>
                              )}
                              {!isRebuilding && book.vectorCount > 0 && (
                                <>
                                  <span aria-hidden="true" className="opacity-45">·</span>
                                  <span className="text-[var(--plip-success-ink)]">
                                    {pickText(locale, {
                                      'zh-CN': '含向量',
                                      'zh-TW': '含向量',
                                      en: 'Vectors',
                                      ja: 'ベクトル済',
                                    })}
                                  </span>
                                </>
                              )}
                            </p>
                          </div>
                          <Button
                            variant="ghost"
                            size="sm"
                            iconOnly
                            pill
                            onClick={() => handleReindexOneBook(book.bookId, book.bookTitle)}
                            disabled={isBusy}
                            aria-busy={isRebuilding || undefined}
                            aria-label={translate("重建《{title}》索引", { title: book.bookTitle })}
                            title={translate(isRebuilding ? "重建中…" : "重建")}
                            className="text-[var(--plip-ink-muted)]"
                          >
                            <RefreshCw
                              aria-hidden="true"
                              className={`size-3.5 ${isRebuilding ? 'motion-safe:animate-spin text-[var(--plip-accent)]' : ''}`}
                            />
                          </Button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              </div>
            </div>
          )}
        </>
      )}
    </SettingsModule>
  );
}
