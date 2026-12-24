import { useCallback, useEffect, useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import {
  hasMissingVideoSubtitles,
  prepareVideoTranscript,
  tryFetchMediaCaptionsAndSave,
} from '../../lib/media/prepareVideoTranscript';
import { getInstalledExternalPluginIdsSync } from '../../lib/native/externalPluginBridge';
import { cancelLocalAsr } from '../../lib/native/localAsr';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import { hasLocalMediaCopy } from '../../lib/native/mediaArchive';
import { isAndroidRuntime, isIosRuntime } from '../../lib/native/tauriBridge';
import { downloadYoutubeVideo, onYoutubeDownloadProgress } from '../../lib/native/youtube';
import type { BookMeta } from '../../types/book';
import { YOUTUBE_SOURCE_PLUGIN_ID } from '../../lib/media/mediaSourceIdentity';

type PreOpenPhase = 'checking' | 'running' | 'subtitles' | 'login' | 'error' | 'unsupported' | 'done';
type ErrorKind = 'download' | 'subtitles';

const YOUTUBE_PLUGIN_ID = YOUTUBE_SOURCE_PLUGIN_ID;

async function loadYoutubePluginAuth() {
  if (import.meta.env.MODE === 'app-store') return null;
  const cachedIds = getInstalledExternalPluginIdsSync();
  if (cachedIds && !cachedIds.has(YOUTUBE_PLUGIN_ID)) return null;
  const host = await import('../../lib/native/pluginHost');
  if (!cachedIds) {
    const installed = await host.listInstalledPlugins().catch(() => []);
    if (!installed.some((item) => item.manifest.id === YOUTUBE_PLUGIN_ID)) return null;
  }
  return host;
}

const needsYoutubeLogin = (message: string): boolean =>
  /login|sign\s*in|cookie|member|private|age|confirm you|登录|会员/i.test(message);

interface YoutubePreOpenModalProps {
  book: BookMeta;
  /** Whether the video still needs a restricted-playback download before subtitles. */
  needsDownload?: boolean;
  onClose: () => void;
  onDownloaded: (bookId: string) => void;
  onSubtitlesReady?: (bookId: string) => Promise<BookMeta | null>;
  onEnterReader: (book: BookMeta) => void;
}

export function YoutubePreOpenModal({
  book,
  needsDownload = true,
  onClose,
  onDownloaded,
  onSubtitlesReady,
  onEnterReader,
}: YoutubePreOpenModalProps) {
  const isMobile = isAndroidRuntime() || isIosRuntime();
  const [phase, setPhase] = useState<PreOpenPhase>(isMobile ? 'unsupported' : 'checking');
  const [errorKind, setErrorKind] = useState<ErrorKind>('download');
  const [percent, setPercent] = useState(0);
  const [message, setMessage] = useState('');
  const [loginBrowserOpened, setLoginBrowserOpened] = useState(false);
  const [inAppLoginWaiting, setInAppLoginWaiting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [youtubePluginInstalled, setYoutubePluginInstalled] = useState<boolean>(() => {
    if (import.meta.env.MODE === 'app-store') return false;
    return Boolean(getInstalledExternalPluginIdsSync()?.has(YOUTUBE_PLUGIN_ID));
  });
  const cookiesInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (import.meta.env.MODE === 'app-store') return;
    let active = true;
    void loadYoutubePluginAuth()
      .then((host) => {
        if (active) setYoutubePluginInstalled(Boolean(host));
      })
      .catch(() => {
        if (active) setYoutubePluginInstalled(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // Sign-in lives in the plip.youtube plugin vault (yt-dlp reads it from there).
  const checkYoutubeAuthCookies = useCallback(async (): Promise<boolean> => {
    const pluginHost = await loadYoutubePluginAuth().catch(() => null);
    return pluginHost
      ? pluginHost.hasPluginAuthCookies(YOUTUBE_PLUGIN_ID).catch(() => false)
      : false;
  }, []);

  const importBrowserAuthCookies = useCallback(async (): Promise<{ signedIn: boolean }> => {
    const pluginHost = await loadYoutubePluginAuth().catch(() => null);
    if (!pluginHost) throw new Error('plugin_missing');
    try {
      await pluginHost.importPluginBrowserCookies(YOUTUBE_PLUGIN_ID);
      return { signedIn: true };
    } catch (err) {
      const code = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      if (code === 'browser_session_not_found') {
        return { signedIn: false };
      }
      throw err;
    }
  }, []);

  const bookRef = useRef(book);
  bookRef.current = book;
  const needsDownloadRef = useRef(needsDownload);
  needsDownloadRef.current = needsDownload;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onDownloadedRef = useRef(onDownloaded);
  onDownloadedRef.current = onDownloaded;
  const onSubtitlesReadyRef = useRef(onSubtitlesReady);
  onSubtitlesReadyRef.current = onSubtitlesReady;
  const onEnterReaderRef = useRef(onEnterReader);
  onEnterReaderRef.current = onEnterReader;
  const phaseRef = useRef<PreOpenPhase>(phase);
  phaseRef.current = phase;
  const browserHarvestTriedRef = useRef(false);
  const enteredRef = useRef(false);
  const cancelledRef = useRef(false);
  const runSeqRef = useRef(0);

  const handleClose = useCallback(() => {
    cancelledRef.current = true;
    runSeqRef.current += 1;
    if (phaseRef.current === 'subtitles') {
      void cancelLocalAsr(bookRef.current.id);
    }
    onCloseRef.current();
  }, []);

  useEffect(() => {
    cancelledRef.current = false;
    return () => {
      cancelledRef.current = true;
      runSeqRef.current += 1;
      if (phaseRef.current === 'subtitles') {
        void cancelLocalAsr(bookRef.current.id);
      }
    };
  }, []);

  const finishAndEnter = useCallback(async (runSeq: number, videoDownloaded: boolean) => {
    if (cancelledRef.current || runSeqRef.current !== runSeq || enteredRef.current) return;
    enteredRef.current = true;
    setPhase('done');
    const current = bookRef.current;
    const refreshed = await onSubtitlesReadyRef.current?.(current.id).catch(() => null);
    if (cancelledRef.current || runSeqRef.current !== runSeq) return;
    const nextBook = refreshed ?? {
      ...current,
      downloadedVideo: Boolean(current.downloadedVideo || videoDownloaded),
    };
    onEnterReaderRef.current(nextBook);
  }, []);

  const handleAuthOrError = useCallback(
    async (
      raw: string,
      kind: ErrorKind,
      allowSilentHarvest: boolean,
      retry: () => Promise<void>,
    ) => {
      if (cancelledRef.current) return;
      if (bookRef.current.youtubeVideoId && needsYoutubeLogin(raw)) {
        if (allowSilentHarvest && !browserHarvestTriedRef.current) {
          browserHarvestTriedRef.current = true;
          setPhase('checking');
          setMessage(translate('正在从浏览器更新 YouTube 登录状态…'));
          try {
            const res = await importBrowserAuthCookies();
            if (cancelledRef.current) return;
            if (res.signedIn) {
              await retry();
              return;
            }
          } catch {
            // Fall through to interactive login prompt.
          }
        }
        setPhase('login');
        setMessage('');
        return;
      }
      setErrorKind(kind);
      setPhase('error');
      setMessage(localizeNativeError(raw));
    },
    [importBrowserAuthCookies],
  );

  const runSubtitlesStage = useCallback(
    async (runSeq: number, allowSilentHarvest: boolean, videoDownloaded: boolean) => {
      const current = bookRef.current;
      const missing = await hasMissingVideoSubtitles(current.id).catch(() => false);
      if (cancelledRef.current || runSeqRef.current !== runSeq) return;
      if (!missing) {
        await finishAndEnter(runSeq, videoDownloaded);
        return;
      }

      setPhase('subtitles');
      setPercent(0);
      setMessage(translate('正在获取字幕…'));

      // Try the source plugin's online captions first (including right after signing
      // in for members-only videos that previously couldn't expose caption tracks).
      if (current.mediaPluginId && current.sourceUrl) {
        try {
          const captionCount = await tryFetchMediaCaptionsAndSave({
            bookId: current.id,
            pluginId: current.mediaPluginId,
            sourceUrl: current.sourceUrl,
            onProgress: (nextMessage, nextPercent) => {
              if (cancelledRef.current || runSeqRef.current !== runSeq) return;
              if (nextMessage) setMessage(nextMessage);
              if (typeof nextPercent === 'number' && Number.isFinite(nextPercent)) {
                setPercent(Math.min(100, Math.max(0, nextPercent)));
              }
            },
          });
          if (cancelledRef.current || runSeqRef.current !== runSeq) return;
          if (captionCount > 0) {
            setPercent(100);
            await finishAndEnter(runSeq, videoDownloaded);
            return;
          }
        } catch (error) {
          console.warn('YouTube captions could not be fetched before opening', error);
        }
      }

      try {
        const result = await prepareVideoTranscript({
          bookId: current.id,
          videoId: current.youtubeVideoId,
          onProgress: (nextMessage, nextPercent) => {
            if (cancelledRef.current || runSeqRef.current !== runSeq) return;
            if (nextMessage) setMessage(nextMessage);
            if (typeof nextPercent === 'number' && Number.isFinite(nextPercent)) {
              setPercent(Math.min(100, Math.max(0, nextPercent)));
            }
          },
        });
        if (cancelledRef.current || runSeqRef.current !== runSeq) return;
        if (current.youtubeVideoId) {
          onDownloadedRef.current(current.id);
        }
        if (result.cueCount > 0) {
          setPercent(100);
          await finishAndEnter(runSeq, true);
          return;
        }
        setErrorKind('subtitles');
        setPhase('error');
        setMessage(translate('未能识别到有效语音内容，暂时无法生成字幕。'));
      } catch (error) {
        if (cancelledRef.current || runSeqRef.current !== runSeq) return;
        const raw = error instanceof Error ? error.message : String(error);
        await handleAuthOrError(raw, 'subtitles', allowSilentHarvest, async () => {
          await runSubtitlesStage(runSeq, false, videoDownloaded);
        });
      }
    },
    [finishAndEnter, handleAuthOrError],
  );

  const startPreparation = useCallback(async (allowSilentHarvest: boolean) => {
    const runSeq = ++runSeqRef.current;
    const current = bookRef.current;
    const videoId = current.youtubeVideoId;
    const alreadyLocal = current.downloadedVideo || (await hasLocalMediaCopy(current.id).catch(() => false));
    if (cancelledRef.current || runSeqRef.current !== runSeq) return;

    if (!needsDownloadRef.current || !videoId || alreadyLocal) {
      if (alreadyLocal && videoId && !current.downloadedVideo) {
        onDownloadedRef.current(current.id);
      }
      await runSubtitlesStage(runSeq, allowSilentHarvest, alreadyLocal);
      return;
    }

    setPhase('running');
    setPercent(0);
    setMessage('');

    try {
      if (allowSilentHarvest && !browserHarvestTriedRef.current && !(await checkYoutubeAuthCookies())) {
        browserHarvestTriedRef.current = true;
        setPhase('checking');
        setMessage(translate('正在读取浏览器中的 YouTube 登录状态…'));
        try {
          await importBrowserAuthCookies();
        } catch {
          // Proceed with download attempt; if auth is required we'll enter login phase cleanly.
        }
        if (cancelledRef.current || runSeqRef.current !== runSeq) return;
        setPhase('running');
        setMessage('');
      }
      await downloadYoutubeVideo(videoId, current.id);
      if (cancelledRef.current || runSeqRef.current !== runSeq) return;
      onDownloadedRef.current(current.id);
      await runSubtitlesStage(runSeq, false, true);
    } catch (error) {
      if (cancelledRef.current || runSeqRef.current !== runSeq) return;
      const raw = error instanceof Error ? error.message : String(error);
      await handleAuthOrError(raw, 'download', allowSilentHarvest, async () => {
        await startPreparation(false);
      });
    }
  }, [checkYoutubeAuthCookies, handleAuthOrError, importBrowserAuthCookies, runSubtitlesStage]);

  useEffect(() => {
    if (isMobile) return;
    const unsubscribe = onYoutubeDownloadProgress((progress) => {
      if (progress.bookId !== book.id) return;
      if (phaseRef.current !== 'running') return;
      if (typeof progress.percent === 'number' && Number.isFinite(progress.percent)) {
        setPercent(Math.min(100, Math.max(0, progress.percent)));
      }
      if (progress.phase === 'error') {
        if (needsYoutubeLogin(progress.message)) {
          setPhase('login');
        } else {
          setErrorKind('download');
          setPhase('error');
          setMessage(localizeNativeError(progress.message));
        }
      } else if (progress.message && progress.phase !== 'done') {
        setMessage(localizeNativeError(progress.message));
      }
    });
    return unsubscribe;
  }, [book.id, isMobile]);

  useEffect(() => {
    if (isMobile) return;
    void startPreparation(true);
  }, [isMobile, startPreparation]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleClose]);

  const handleOpenInAppLogin = async () => {
    setBusy(true);
    setInAppLoginWaiting(true);
    setMessage('');
    try {
      const pluginHost = await loadYoutubePluginAuth().catch(() => null);
      if (!pluginHost) throw new Error('plugin_missing');
      const signedIn = await pluginHost.openPluginWebviewLogin(YOUTUBE_PLUGIN_ID);
      if (signedIn && !cancelledRef.current) {
        setLoginBrowserOpened(false);
        await startPreparation(false);
      }
    } catch (error) {
      setMessage(localizeNativeError(error instanceof Error ? error.message : String(error)));
    } finally {
      setInAppLoginWaiting(false);
      setBusy(false);
    }
  };

  const handleOpenBrowserLogin = async () => {
    setBusy(true);
    setMessage('');
    try {
      const pluginHost = await loadYoutubePluginAuth().catch(() => null);
      if (!pluginHost) throw new Error('plugin_missing');
      await pluginHost.openPluginExternalLogin(YOUTUBE_PLUGIN_ID);
      setLoginBrowserOpened(true);
    } catch (error) {
      setMessage(localizeNativeError(error instanceof Error ? error.message : String(error)));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveAndDownload = async () => {
    setBusy(true);
    setMessage('');
    try {
      const result = await importBrowserAuthCookies();
      if (!result.signedIn) {
        setMessage(translate('尚未检测到浏览器中的 YouTube 登录状态，请先在浏览器完成登录。'));
        return;
      }
      setLoginBrowserOpened(false);
      await startPreparation(false);
    } catch (error) {
      setMessage(localizeNativeError(error instanceof Error ? error.message : String(error)));
    } finally {
      setBusy(false);
    }
  };

  const handlePluginCookiesFilePicked = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || busy) return;
    if (file.size === 0 || file.size > 2 * 1024 * 1024) {
      setMessage(translate('cookies.txt 文件需在 2 MB 以内。'));
      return;
    }
    setBusy(true);
    setMessage('');
    try {
      const pluginHost = await loadYoutubePluginAuth();
      if (!pluginHost) {
        setMessage(translate('未在 cookies.txt 中检测到有效的已登录 Cookie。'));
        return;
      }
      const text = await file.text();
      const ok = await pluginHost.importPluginCookiesText(YOUTUBE_PLUGIN_ID, text);
      if (!ok) {
        setMessage(translate('未在 cookies.txt 中检测到有效的已登录 Cookie。'));
        return;
      }
      setLoginBrowserOpened(false);
      await startPreparation(false);
    } catch (error) {
      setMessage(localizeNativeError(error instanceof Error ? error.message : String(error)));
    } finally {
      setBusy(false);
    }
  };

  const handleImportCookieFile = () => {
    setMessage('');
    if (!youtubePluginInstalled) {
      setMessage(localizeNativeError('plugin_missing'));
      return;
    }
    cookiesInputRef.current?.click();
  };

  const youtubeUrl = book.youtubeVideoId
    ? `https://www.youtube.com/watch?v=${book.youtubeVideoId}`
    : null;

  return (
    <div
      className="fixed inset-0 z-[75] flex items-center justify-center bg-black/45 p-4 backdrop-blur-xs"
      role="dialog"
      aria-modal="true"
      aria-labelledby="yt-preopen-title"
      onClick={handleClose}
    >
      <div
        className="w-full max-w-md max-h-[85dvh] overflow-y-auto overscroll-contain rounded-2xl border border-[var(--plip-border)] bg-[var(--plip-surface)] p-5 shadow-2xl"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="space-y-1.5">
          <h2 id="yt-preopen-title" className="text-[15px] font-semibold text-[var(--plip-ink)]">
            {phase === 'login'
              ? translate('需要登录 YouTube 才能播放该视频')
              : phase === 'unsupported'
                ? translate('该视频为频道会员专属或受限内容')
                : phase === 'subtitles'
                  ? translate('正在生成字幕')
                  : translate('正在准备本地视频')}
          </h2>
          <p className="line-clamp-2 text-xs text-[var(--plip-ink-soft)]">{book.title}</p>
        </div>

        <div className="mt-4 space-y-3 text-xs">
          {phase === 'checking' && (
            <div className="space-y-2 rounded-xl bg-[var(--plip-surface-muted)]/70 p-3.5 text-[var(--plip-ink-soft)]">
              <p className="text-[var(--plip-ink)]">{message || translate('正在检查视频播放权限与登录状态…')}</p>
            </div>
          )}

          {phase === 'running' && (
            <div className="space-y-2.5 rounded-xl bg-[var(--plip-surface-muted)]/70 p-3.5">
              <div className="flex items-center justify-between gap-2 text-[var(--plip-ink)]">
                <span>{translate('该视频是频道会员专属内容，正在自动下载以便本地播放。')}</span>
                <span className="shrink-0 font-mono text-[11px] text-[var(--plip-accent)]">
                  {Math.round(percent)}%
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--plip-border)]">
                <div
                  className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-200"
                  style={{ width: `${Math.max(4, Math.round(percent))}%` }}
                />
              </div>
              {message && (
                <p className="text-[11px] text-[var(--plip-ink-soft)]">{message}</p>
              )}
            </div>
          )}

          {phase === 'subtitles' && (
            <div className="space-y-2.5 rounded-xl bg-[var(--plip-surface-muted)]/70 p-3.5">
              <div className="flex items-center justify-between gap-2 text-[var(--plip-ink)]">
                <span>{translate('字幕生成完成后将自动进入阅读页。')}</span>
                <span className="shrink-0 font-mono text-[11px] text-[var(--plip-accent)]">
                  {Math.round(percent)}%
                </span>
              </div>
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-[var(--plip-border)]">
                <div
                  className="h-full rounded-full bg-[var(--plip-accent)] transition-[width] duration-200"
                  style={{ width: `${Math.max(4, Math.round(percent))}%` }}
                />
              </div>
              {message && (
                <p className="text-[11px] text-[var(--plip-ink-soft)]">{message}</p>
              )}
            </div>
          )}

          {phase === 'done' && (
            <div className="rounded-xl bg-emerald-500/10 p-3.5 text-emerald-700 dark:text-emerald-400">
              {translate('字幕已准备好，正在进入阅读页…')}
            </div>
          )}

          {phase === 'login' && (
            <div className="space-y-2.5 rounded-xl bg-[var(--plip-surface-muted)]/70 p-3.5 leading-relaxed text-[var(--plip-ink-soft)]">
              <p className="text-[var(--plip-ink)]">
                {translate('下载会员或受限视频需要先登录 YouTube。')}
              </p>
              <p>
                {inAppLoginWaiting
                  ? translate('请在弹出的窗口中登录 YouTube，完成后将自动保存并开始下载。')
                  : loginBrowserOpened
                    ? translate('在浏览器中完成登录（含通行密钥），然后回到这里读取登录状态。')
                    : translate('请使用有观看权限的账号在浏览器中登录 YouTube，再点击下方按钮读取登录状态并下载。')}
              </p>
              {message && (
                <p role="alert" className="text-[var(--plip-danger)]">
                  {message}
                </p>
              )}
            </div>
          )}

          {phase === 'error' && (
            <div className="space-y-1.5 rounded-xl bg-[var(--plip-surface-muted)]/70 p-3.5">
              <p className="font-medium text-[var(--plip-danger)]">
                {errorKind === 'subtitles' ? translate('字幕生成失败') : translate('下载失败')}
              </p>
              {message && (
                <p className="break-words leading-relaxed text-[var(--plip-ink-soft)]">{message}</p>
              )}
            </div>
          )}

          {phase === 'unsupported' && (
            <div className="rounded-xl bg-[var(--plip-surface-muted)]/70 p-3.5 leading-relaxed text-[var(--plip-ink-soft)]">
              {translate('当前平台不支持下载受限 YouTube 视频，请在桌面端下载后同步，或在 YouTube 中观看。')}
            </div>
          )}
        </div>

        <div className="mt-4 flex flex-col gap-2 text-xs">
          {phase === 'login' && (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleOpenInAppLogin()}
                className="inline-flex h-8.5 w-full items-center justify-center rounded-xl bg-[var(--plip-accent)] px-3 font-medium text-white cursor-pointer hover:opacity-90 disabled:opacity-50"
              >
                {translate('应用内登录 YouTube')}
              </button>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleOpenBrowserLogin()}
                  className="inline-flex h-8 flex-1 items-center justify-center rounded-xl bg-[var(--plip-accent-soft)] px-3 font-medium text-[var(--plip-accent)] cursor-pointer hover:opacity-85 disabled:opacity-50"
                >
                  {translate('在浏览器中登录 YouTube')}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSaveAndDownload()}
                  className="inline-flex h-8 flex-1 items-center justify-center rounded-xl bg-[var(--plip-surface-muted)] px-3 font-medium text-[var(--plip-ink)] cursor-pointer hover:opacity-85 disabled:opacity-50"
                >
                  {translate('我已登录，保存并下载')}
                </button>
              </div>
              <input
                ref={cookiesInputRef}
                type="file"
                accept=".txt,.cookies,text/plain"
                className="hidden"
                onChange={(event) => void handlePluginCookiesFilePicked(event)}
              />
              <button
                type="button"
                disabled={busy}
                onClick={() => void handleImportCookieFile()}
                className="inline-flex h-8 w-full items-center justify-center rounded-xl bg-[var(--plip-surface-muted)] px-3 font-medium text-[var(--plip-ink)] cursor-pointer hover:opacity-85 disabled:opacity-50"
              >
                {translate('导入 cookies.txt')}
              </button>
            </>
          )}

          {phase === 'error' && (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void startPreparation(true)}
                className="inline-flex h-8 flex-1 items-center justify-center rounded-xl bg-[var(--plip-accent)] px-3 font-medium text-white cursor-pointer hover:opacity-90 disabled:opacity-50"
              >
                {errorKind === 'subtitles' ? translate('重试生成字幕') : translate('重新下载')}
              </button>
              {book.youtubeVideoId && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => { setPhase('login'); setMessage(''); }}
                  className="inline-flex h-8 flex-1 items-center justify-center rounded-xl bg-[var(--plip-accent-soft)] px-3 font-medium text-[var(--plip-accent)] cursor-pointer hover:opacity-85 disabled:opacity-50"
                >
                  {translate('登录 YouTube')}
                </button>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {youtubeUrl && (
              <a
                href={youtubeUrl}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-8 items-center rounded-xl px-2.5 font-medium text-[var(--plip-accent)] hover:bg-[var(--plip-accent-soft)]"
              >
                {translate('在 YouTube 中打开')}
              </a>
            )}
            <button
              type="button"
              onClick={handleClose}
              className="inline-flex h-8 items-center rounded-xl px-2.5 font-medium text-[var(--plip-ink-soft)] cursor-pointer hover:text-[var(--plip-ink)]"
            >
              {translate('取消')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
