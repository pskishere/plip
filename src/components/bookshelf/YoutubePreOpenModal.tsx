import { useCallback, useEffect, useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import { localizeNativeError } from '../../lib/native/localizedErrors';
import { isAndroidRuntime, isIosRuntime } from '../../lib/native/tauriBridge';
import {
  downloadYoutubeVideo,
  hasYoutubeCookies,
  importYoutubeBrowserCookies,
  importYoutubeCookieFile,
  onYoutubeDownloadProgress,
  openYoutubeLogin,
  pickYoutubeCookieFile,
} from '../../lib/native/youtube';
import type { BookMeta } from '../../types/book';

type PreOpenPhase = 'checking' | 'running' | 'login' | 'error' | 'unsupported' | 'done';

const needsYoutubeLogin = (message: string): boolean =>
  /login|sign\s*in|cookie|member|private|age|confirm you|登录|会员/i.test(message);

interface YoutubePreOpenModalProps {
  book: BookMeta;
  onClose: () => void;
  onDownloaded: (bookId: string) => void;
  onEnterReader: (book: BookMeta) => void;
}

export function YoutubePreOpenModal({
  book,
  onClose,
  onDownloaded,
  onEnterReader,
}: YoutubePreOpenModalProps) {
  const isMobile = isAndroidRuntime() || isIosRuntime();
  const [phase, setPhase] = useState<PreOpenPhase>(isMobile ? 'unsupported' : 'checking');
  const [percent, setPercent] = useState(0);
  const [message, setMessage] = useState('');
  const [loginBrowserOpened, setLoginBrowserOpened] = useState(false);
  const [busy, setBusy] = useState(false);

  const bookRef = useRef(book);
  bookRef.current = book;
  const onDownloadedRef = useRef(onDownloaded);
  onDownloadedRef.current = onDownloaded;
  const onEnterReaderRef = useRef(onEnterReader);
  onEnterReaderRef.current = onEnterReader;
  const browserHarvestTriedRef = useRef(false);
  const enteredRef = useRef(false);

  const finishAndEnter = useCallback(() => {
    if (enteredRef.current) return;
    enteredRef.current = true;
    const current = bookRef.current;
    onDownloadedRef.current(current.id);
    onEnterReaderRef.current({ ...current, downloadedVideo: true });
  }, []);

  const startDownload = useCallback(async (allowSilentHarvest: boolean) => {
    const videoId = bookRef.current.youtubeVideoId;
    if (!videoId) return;
    setPhase('running');
    setPercent(0);
    setMessage('');

    try {
      if (allowSilentHarvest && !browserHarvestTriedRef.current && !(await hasYoutubeCookies())) {
        browserHarvestTriedRef.current = true;
        setPhase('checking');
        setMessage(translate('正在读取浏览器中的 YouTube 登录状态…'));
        try {
          await importYoutubeBrowserCookies();
        } catch {
          // Proceed with download attempt; if auth is required we'll enter login phase cleanly.
        }
        setPhase('running');
        setMessage('');
      }
      await downloadYoutubeVideo(videoId, bookRef.current.id);
      setPhase('done');
      finishAndEnter();
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      if (needsYoutubeLogin(raw)) {
        if (allowSilentHarvest && !browserHarvestTriedRef.current) {
          browserHarvestTriedRef.current = true;
          setPhase('checking');
          setMessage(translate('正在从浏览器更新 YouTube 登录状态…'));
          try {
            const res = await importYoutubeBrowserCookies();
            if (res.signedIn) {
              await startDownload(false);
              return;
            }
          } catch {
            // Fall through to interactive login prompt.
          }
        }
        setPhase('login');
        setMessage('');
      } else {
        setPhase('error');
        setMessage(localizeNativeError(raw));
      }
    }
  }, [finishAndEnter]);

  useEffect(() => {
    if (isMobile) return;
    const unsubscribe = onYoutubeDownloadProgress((progress) => {
      if (progress.bookId !== book.id) return;
      if (typeof progress.percent === 'number' && Number.isFinite(progress.percent)) {
        setPercent(Math.min(100, Math.max(0, progress.percent)));
      }
      if (progress.phase === 'done') {
        setPhase('done');
        finishAndEnter();
      } else if (progress.phase === 'error') {
        if (needsYoutubeLogin(progress.message)) {
          setPhase('login');
        } else {
          setPhase('error');
          setMessage(localizeNativeError(progress.message));
        }
      } else if (progress.message) {
        setMessage(localizeNativeError(progress.message));
      }
    });
    return unsubscribe;
  }, [book.id, finishAndEnter, isMobile]);

  useEffect(() => {
    if (isMobile) return;
    void startDownload(true);
  }, [isMobile, startDownload]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleOpenBrowserLogin = async () => {
    setBusy(true);
    setMessage('');
    try {
      await openYoutubeLogin();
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
      const result = await importYoutubeBrowserCookies();
      if (!result.signedIn) {
        setMessage(translate('尚未检测到浏览器中的 YouTube 登录状态，请先在浏览器完成登录。'));
        return;
      }
      setLoginBrowserOpened(false);
      await startDownload(false);
    } catch (error) {
      setMessage(localizeNativeError(error instanceof Error ? error.message : String(error)));
    } finally {
      setBusy(false);
    }
  };

  const handleImportCookieFile = async () => {
    setBusy(true);
    setMessage('');
    try {
      const path = await pickYoutubeCookieFile();
      if (!path) return;
      await importYoutubeCookieFile(path);
      setLoginBrowserOpened(false);
      await startDownload(false);
    } catch (error) {
      setMessage(localizeNativeError(error instanceof Error ? error.message : String(error)));
    } finally {
      setBusy(false);
    }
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
      onClick={onClose}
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

          {phase === 'done' && (
            <div className="rounded-xl bg-emerald-500/10 p-3.5 text-emerald-700 dark:text-emerald-400">
              {translate('下载完成，正在切换到本地播放…')}
            </div>
          )}

          {phase === 'login' && (
            <div className="space-y-2.5 rounded-xl bg-[var(--plip-surface-muted)]/70 p-3.5 leading-relaxed text-[var(--plip-ink-soft)]">
              <p className="text-[var(--plip-ink)]">
                {translate('下载会员或受限视频需要先登录 YouTube。')}
              </p>
              <p>
                {loginBrowserOpened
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
              <p className="font-medium text-[var(--plip-danger)]">{translate('下载失败')}</p>
              {message && (
                <p className="break-words leading-relaxed text-[var(--plip-ink-soft)]">{message}</p>
              )}
            </div>
          )}

          {phase === 'unsupported' && (
            <div className="rounded-xl bg-[var(--plip-surface-muted)]/70 p-3.5 leading-relaxed text-[var(--plip-ink-soft)]">
              {translate('当前平台不支持下载受限 YouTube 视频，你可以进入阅读页查看字幕与翻译，或在 YouTube 中观看。')}
            </div>
          )}
        </div>

        <div className="mt-4 flex flex-col gap-2 text-xs">
          {phase === 'login' && (
            <>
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
                  className="inline-flex h-8 flex-1 items-center justify-center rounded-xl bg-[var(--plip-accent)] px-3 font-medium text-white cursor-pointer hover:opacity-90 disabled:opacity-50"
                >
                  {translate('我已登录，保存并下载')}
                </button>
              </div>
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
                onClick={() => void startDownload(true)}
                className="inline-flex h-8 flex-1 items-center justify-center rounded-xl bg-[var(--plip-accent)] px-3 font-medium text-white cursor-pointer hover:opacity-90 disabled:opacity-50"
              >
                {translate('重新下载')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => { setPhase('login'); setMessage(''); }}
                className="inline-flex h-8 flex-1 items-center justify-center rounded-xl bg-[var(--plip-accent-soft)] px-3 font-medium text-[var(--plip-accent)] cursor-pointer hover:opacity-85 disabled:opacity-50"
              >
                {translate('登录 YouTube')}
              </button>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <button
              type="button"
              onClick={() => onEnterReader(book)}
              className="inline-flex h-8 items-center rounded-xl bg-[var(--plip-surface-muted)] px-3 font-medium text-[var(--plip-ink)] cursor-pointer hover:opacity-85"
            >
              {phase === 'running'
                ? translate('先进入阅读页（后台继续下载）')
                : translate('仅看字幕进入阅读页')}
            </button>
            <div className="flex items-center gap-2">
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
                onClick={onClose}
                className="inline-flex h-8 items-center rounded-xl px-2.5 font-medium text-[var(--plip-ink-soft)] cursor-pointer hover:text-[var(--plip-ink)]"
              >
                {translate('取消')}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
