import { useCallback, useEffect, useRef, useState } from 'react';
import { translate, useLocale, type Message } from '../../lib/i18n';
import {
  normalizeSourceError,
  resolvePluginDisplayName,
  type SourceBookItem,
  type SourceErrorCode,
} from '../../core/plugins/sourceProtocol';
import {
  cancelPluginDownload,
  cleanupPluginDownload,
  createPluginDownloadId,
  downloadPluginFile,
  downloadPluginFileToTemp,
  fetchPluginAsset,
  getNativePluginRuntime,
  readPluginDownloadedFile,
  type InstalledPluginInfo,
  type PluginDownloadProgress,
} from '../../lib/native/pluginHost';
import { isTauriApp, type NativeBookSource } from '../../lib/native/tauriBridge';
import { Drawer, DrawerHeader } from '../common/Drawer';
import { Download, Loader2, RotateCcw, Search, UserRound } from '../icons/IconfontIcons';

export interface ExternalBookImportMeta {
  title?: string;
  author?: string;
  coverDataUrl?: string;
}

const SOURCE_ERROR_MESSAGES: Record<SourceErrorCode, Message> = {
  network: '连接书库失败，请检查网络后重试。',
  timeout: '书库响应超时，请重试。',
  rate_limited: '书库请求过于频繁，请稍后再试。',
  auth_required: '该书源需要登录后才能下载。',
  quota: '今天的下载额度已用完，请在额度恢复后再试。',
  unavailable: '书库暂时无法连接，请稍后重试。',
  invalid_response: '书库返回了无法识别的数据，请稍后重试。',
  file_unavailable: '这个版本暂时无法下载，可以选择其他版本。',
};

function formatSourceError(error: unknown): string {
  const raw = typeof error === 'string' ? error : error instanceof Error ? error.message : '';
  if (raw === 'plugin_tripped') return translate('该插件多次超时或异常已自动暂停，可点击下方重置后再试。');
  if (raw === 'too_large') return translate('这本书超过了当前单次下载上限（256 MB）。');
  return translate(SOURCE_ERROR_MESSAGES[normalizeSourceError(error)]);
}

export function ExternalBookSourceDrawer({
  plugin,
  initialQuery = '',
  authVersion,
  onClose,
  onImportBook,
  onOpenAuth,
}: {
  plugin: InstalledPluginInfo;
  initialQuery?: string;
  authVersion?: number;
  onClose: () => void;
  onImportBook?: (source: File | NativeBookSource, meta?: ExternalBookImportMeta) => Promise<void>;
  onOpenAuth?: () => void;
}) {
  const locale = useLocale();
  const { manifest } = plugin;
  const displayName = resolvePluginDisplayName(manifest, locale);
  const canDownload = Boolean(onImportBook && manifest.capabilities.includes('book-download'));

  const [query, setQuery] = useState(initialQuery);
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [hasSearched, setHasSearched] = useState(false);
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<SourceBookItem[]>([]);
  const [coversById, setCoversById] = useState<Record<string, string>>({});
  const [hasNext, setHasNext] = useState(false);
  const [totalPages, setTotalPages] = useState<number | undefined>(undefined);
  const [searching, setSearching] = useState(false);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState<PluginDownloadProgress | null>(null);
  const activeDownloadIdRef = useRef<string | null>(null);
  const [error, setError] = useState('');
  const [authNeeded, setAuthNeeded] = useState(false);
  const [notice, setNotice] = useState('');
  const [tripped, setTripped] = useState(() => getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
  const searchSeqRef = useRef(0);
  const prevAuthVersionRef = useRef(authVersion);
  const authNeededRef = useRef(authNeeded);
  authNeededRef.current = authNeeded;
  const errorRef = useRef(error);
  errorRef.current = error;

  useEffect(() => {
    const runtime = getNativePluginRuntime();
    const syncHealth = () => setTripped(runtime.getHealth(manifest.id) === 'tripped');
    syncHealth();
    return runtime.subscribe(syncHealth);
  }, [manifest.id]);

  useEffect(() => {
    return () => {
      searchSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    if (authVersion === undefined || authVersion === prevAuthVersionRef.current) return;
    prevAuthVersionRef.current = authVersion;
    if (authNeededRef.current || errorRef.current === translate('该书源需要登录后才能下载。')) {
      setError('');
    }
    setAuthNeeded(false);
  }, [authVersion]);

  const runSearch = useCallback(async (targetQuery: string, targetPage: number) => {
    const clean = targetQuery.trim();
    if (!clean) return;
    const seq = ++searchSeqRef.current;
    setSubmittedQuery(clean);
    setSearching(true);
    setError('');
    setNotice('');
    setAuthNeeded(false);
    try {
      const result = await getNativePluginRuntime().searchBooks(manifest.id, {
        query: clean,
        page: targetPage,
      });
      if (searchSeqRef.current !== seq) return;
      const nextItems = Array.isArray(result?.items) ? result.items : [];
      setItems(nextItems);
      setCoversById({});
      setHasNext(Boolean(result?.hasNext));
      setTotalPages(typeof result?.totalPages === 'number' ? result.totalPages : undefined);
      setPage(targetPage);
      setHasSearched(true);
      setTripped(false);
      // Best-effort lazy cover fetch for all items through the host's asset-domain allowlist (no cookies).
      const coverTasks = nextItems.filter(
        (item): item is SourceBookItem & { coverUrl: string } => Boolean(item.coverUrl),
      );
      if (coverTasks.length > 0) {
        const CONCURRENCY = 6;
        void (async () => {
          let cursor = 0;
          const worker = async () => {
            while (cursor < coverTasks.length) {
              if (searchSeqRef.current !== seq) return;
              const item = coverTasks[cursor++]!;
              try {
                const dataUrl = await fetchPluginAsset(manifest.id, item.coverUrl);
                if (searchSeqRef.current !== seq || !dataUrl) continue;
                setCoversById((prev) => ({ ...prev, [item.externalId]: dataUrl }));
              } catch {
                // Best-effort cover fetch; ignore individual failures.
              }
            }
          };
          await Promise.all(
            Array.from({ length: Math.min(CONCURRENCY, coverTasks.length) }, () => worker()),
          );
        })();
      }
    } catch (err) {
      if (searchSeqRef.current !== seq) return;
      setTripped(getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
      setAuthNeeded(normalizeSourceError(err) === 'auth_required');
      setError(formatSourceError(err));
    } finally {
      if (searchSeqRef.current === seq) setSearching(false);
    }
  }, [manifest.id]);

  useEffect(() => {
    const clean = initialQuery.trim();
    if (!clean) return;
    setQuery(clean);
    void runSearch(clean, 1);
  }, [initialQuery, runSearch]);

  useEffect(() => {
    return () => {
      if (activeDownloadIdRef.current) {
        void cancelPluginDownload(activeDownloadIdRef.current);
      }
    };
  }, []);

  const formatDrawerDownloadLabel = (progress: PluginDownloadProgress | null) => {
    if (progress?.percent !== undefined) {
      return translate('下载中 {percent}%', { percent: progress.percent });
    }
    if (progress && progress.downloadedBytes > 0) {
      const size = progress.downloadedBytes >= 1024 * 1024
        ? `${(progress.downloadedBytes / (1024 * 1024)).toFixed(1)} MB`
        : progress.downloadedBytes >= 1024
          ? `${Math.round(progress.downloadedBytes / 1024)} KB`
          : `${progress.downloadedBytes} B`;
      return translate('已下载 {size}', { size });
    }
    return translate('导入中…');
  };

  const handleImport = async (item: SourceBookItem) => {
    if (!onImportBook || importingId !== null) return;
    setImportingId(item.externalId);
    setDownloadProgress(null);
    setError('');
    setNotice('');
    setAuthNeeded(false);
    let stagedDownloadId: string | null = null;
    try {
      let source: File | NativeBookSource;
      let coverDataUrl: string | undefined;
      let fileName = `${item.title || 'ebook'}.bin`;
      try {
        const runtime = getNativePluginRuntime();
        const resolved = await runtime.resolveBookDownload(manifest.id, {
          externalId: item.externalId,
          item,
        });
        if (!resolved.ok) {
          const isTripped = runtime.getHealth(manifest.id) === 'tripped';
          setTripped(isTripped);
          setAuthNeeded(resolved.errorCode === 'auth_required');
          setError(isTripped ? formatSourceError('plugin_tripped') : formatSourceError(resolved.errorCode));
          return;
        }
        fileName = resolved.fileName || fileName;
        const cachedCover = coversById[item.externalId];
        const coverPromise = cachedCover
          ? Promise.resolve(cachedCover)
          : item.coverUrl
            ? fetchPluginAsset(manifest.id, item.coverUrl).catch(() => undefined)
            : Promise.resolve(undefined);

        if (isTauriApp()) {
          const downloadId = createPluginDownloadId();
          activeDownloadIdRef.current = downloadId;
          const [staged, fetchedCover] = await Promise.all([
            downloadPluginFileToTemp(manifest.id, resolved.url, fileName, {
              headers: resolved.headers,
              downloadId,
              onProgress: (progress) => setDownloadProgress(progress),
            }),
            coverPromise,
          ]);
          activeDownloadIdRef.current = null;
          stagedDownloadId = staged.downloadId;
          coverDataUrl = fetchedCover;
          source = {
            name: fileName,
            nativePath: staged.path,
            read: async () => {
              const bytes = await readPluginDownloadedFile(staged.downloadId);
              const copy = new Uint8Array(bytes.byteLength);
              copy.set(bytes);
              return new File([copy], fileName);
            },
          };
        } else {
          const [bytes, fetchedCover] = await Promise.all([
            downloadPluginFile(manifest.id, resolved.url, resolved.headers),
            coverPromise,
          ]);
          coverDataUrl = fetchedCover;
          const blobPart: BlobPart =
            bytes.buffer instanceof ArrayBuffer
            && bytes.byteOffset === 0
            && bytes.byteLength === bytes.buffer.byteLength
              ? bytes.buffer
              : (() => {
                  const copy = new Uint8Array(bytes.byteLength);
                  copy.set(bytes);
                  return copy;
                })();
          source = new File([blobPart], fileName);
        }
      } catch (err) {
        const rawMsg = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
        if (rawMsg === 'cancelled') {
          setNotice(translate('已取消下载'));
          return;
        }
        setTripped(getNativePluginRuntime().getHealth(manifest.id) === 'tripped');
        setAuthNeeded(normalizeSourceError(err) === 'auth_required');
        setError(formatSourceError(err));
        return;
      }

      try {
        await onImportBook(source, {
          title: item.title || undefined,
          author: item.author || undefined,
          coverDataUrl,
        });
        setNotice(translate('已导入「{title}」到书架', { title: item.title || fileName }));
      } catch (err) {
        const msg = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
        setError(msg.trim() || translate('操作失败，请稍后重试。'));
      }
    } finally {
      activeDownloadIdRef.current = null;
      if (stagedDownloadId) {
        void cleanupPluginDownload(stagedDownloadId);
      }
      setImportingId(null);
      setDownloadProgress(null);
    }
  };

  return (
    <Drawer label={displayName} width="sm:max-w-xl" onClose={onClose}>
      <DrawerHeader title={displayName} onClose={onClose} />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void runSearch(query, 1);
        }}
        className="flex items-center gap-2 border-b border-[var(--plip-border)] px-4 py-3"
      >
        <Search className="size-4 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />
        <input
          data-drawer-autofocus
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={translate('输入书名、作者或关键词搜索…')}
          className="min-w-0 flex-1 bg-transparent text-xs text-[var(--plip-ink)] outline-none placeholder:text-[var(--plip-ink-muted)]"
        />
        <button
          type="submit"
          disabled={searching || !query.trim()}
          className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent)] px-3 text-xs font-medium text-white transition hover:opacity-90 disabled:opacity-50"
        >
          {searching && <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />}
          <span>{translate('搜索')}</span>
        </button>
        {onOpenAuth && (
          <button
            type="button"
            onClick={onOpenAuth}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 text-xs font-medium text-[var(--plip-ink-soft)] transition hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)]"
          >
            <UserRound className="size-3.5" aria-hidden="true" />
            <span>{translate('账号')}</span>
          </button>
        )}
      </form>

      <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto overscroll-contain p-4 text-xs">
        {error && (
          <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--plip-danger-soft)] px-3 py-2 text-[11.5px] text-[var(--plip-danger)]">
            <span>{error}</span>
            <div className="flex items-center gap-1.5">
              {authNeeded && onOpenAuth && (
                <button
                  type="button"
                  onClick={onOpenAuth}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md bg-[var(--plip-surface)] px-2 text-[11px] font-medium text-[var(--plip-ink)]"
                >
                  <UserRound className="size-3" aria-hidden="true" />
                  <span>{translate('登录')}</span>
                </button>
              )}
              {tripped && (
                <button
                  type="button"
                  onClick={() => {
                    getNativePluginRuntime().resetHealth(manifest.id);
                    setTripped(false);
                    setError('');
                  }}
                  className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md bg-[var(--plip-surface)] px-2 text-[11px] font-medium text-[var(--plip-ink)]"
                >
                  <RotateCcw className="size-3" aria-hidden="true" />
                  <span>{translate('重置插件状态')}</span>
                </button>
              )}
            </div>
          </div>
        )}

        {notice && (
          <p role="status" className="rounded-xl bg-[var(--plip-accent-soft)]/60 px-3 py-2 text-[11.5px] text-[var(--plip-accent)]">
            {notice}
          </p>
        )}

        {items.length === 0 && !searching ? (
          <p className="rounded-xl bg-[var(--plip-surface-muted)]/50 px-3 py-6 text-center text-xs text-[var(--plip-ink-muted)]">
            {hasSearched && !error
              ? translate('未找到相关书籍')
              : translate('在上方输入关键词搜索书籍。')}
          </p>
        ) : (
          <ul className="space-y-1.5">
            {items.map((item) => {
              const busy = importingId === item.externalId;
              const cover = coversById[item.externalId];
              return (
                <li
                  key={item.externalId}
                  className="flex items-center justify-between gap-3 rounded-xl border border-[var(--plip-border)]/70 bg-[var(--plip-surface-muted)]/35 px-3 py-2"
                >
                  {cover && (
                    <img
                      src={cover}
                      alt=""
                      className="h-11 w-8 shrink-0 rounded object-cover shadow-2xs"
                    />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-semibold text-[var(--plip-ink)]">{item.title}</p>
                    <p className="mt-0.5 truncate text-[11px] text-[var(--plip-ink-muted)]">
                      {[item.author, item.ext?.toUpperCase(), item.sizeText].filter(Boolean).join(' · ') || item.externalId}
                    </p>
                  </div>
                  {canDownload && (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={importingId !== null}
                        onClick={() => void handleImport(item)}
                        className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 rounded-lg bg-[var(--plip-accent-soft)] px-2.5 text-[11px] font-medium text-[var(--plip-accent)] transition hover:bg-[var(--plip-accent)] hover:text-white disabled:opacity-50"
                      >
                        {busy
                          ? <Loader2 className="size-3 motion-safe:animate-spin" aria-hidden="true" />
                          : <Download className="size-3" aria-hidden="true" />}
                        <span className="tabular-nums">
                          {busy ? formatDrawerDownloadLabel(downloadProgress) : translate('加入书架')}
                        </span>
                      </button>
                      {busy && isTauriApp() && (
                        <button
                          type="button"
                          onClick={() => activeDownloadIdRef.current && void cancelPluginDownload(activeDownloadIdRef.current)}
                          aria-label={translate('取消下载')}
                          className="inline-flex h-7 shrink-0 cursor-pointer items-center rounded-lg px-2 text-[11px] font-medium text-[var(--plip-danger)] transition hover:bg-[var(--plip-danger-soft)]"
                        >
                          {translate('取消')}
                        </button>
                      )}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}

        {(items.length > 0 || page > 1) && (page > 1 || hasNext) && (
          <div className="flex items-center justify-between pt-2 text-[11px] text-[var(--plip-ink-muted)]">
            <button
              type="button"
              disabled={searching || page <= 1 || !submittedQuery}
              onClick={() => void runSearch(submittedQuery, page - 1)}
              className="h-7 cursor-pointer rounded-lg bg-[var(--plip-surface-muted)] px-3 font-medium text-[var(--plip-ink)] disabled:opacity-40"
            >
              {translate('上一页')}
            </button>
            <span className="tabular-nums">
              {totalPages ? `${page} / ${totalPages}` : `${page}`}
            </span>
            <button
              type="button"
              disabled={searching || !hasNext || !submittedQuery}
              onClick={() => void runSearch(submittedQuery, page + 1)}
              className="h-7 cursor-pointer rounded-lg bg-[var(--plip-surface-muted)] px-3 font-medium text-[var(--plip-ink)] disabled:opacity-40"
            >
              {translate('下一页')}
            </button>
          </div>
        )}
      </div>
    </Drawer>
  );
}
