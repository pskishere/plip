import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { translate } from '../../lib/i18n';
import { triggerHaptic } from '../../lib/native/haptics';
import { setMobileKeepScreenOn } from '../../lib/native/mobileNative';
import type { NativeBookSource } from '../../lib/native/tauriBridge';
import { formatFileSize } from '../../lib/utils';
import { Badge } from '../common/Badge';
import { Check, Copy, LoaderCircle, RefreshCw, Wifi } from '../icons/IconfontIcons';

interface WifiTransferStatus {
  running: boolean;
  sessionId: number;
  url: string | null;
  urls?: string[];
  ip: string | null;
  port: number | null;
  uploadedCount: number;
}

interface WifiUploadedFileEvent {
  id: string;
  name: string;
  path: string;
  size: number;
}

interface ReceivedItem {
  id: string;
  name: string;
  size: number;
  status: 'queued' | 'imported' | 'failed';
}

interface QueuedUpload {
  event: WifiUploadedFileEvent;
  retries: number;
}

export type WifiImportResult = {
  imported: number;
  failed: number;
  busy?: boolean;
};

const MAX_BUSY_RETRIES = 25;
const BUSY_RETRY_DELAY_MS = 400;

async function copyTextToClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to legacy textarea selection copy for restricted WebViews.
  }
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    textarea.style.pointerEvents = 'none';
    document.body.appendChild(textarea);
    textarea.focus();
    textarea.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

export function WifiTransferPanel({
  onImportSources,
  onToast,
}: {
  onImportSources: (sources: (File | NativeBookSource)[]) => Promise<WifiImportResult | void>;
  onToast?: (message: string) => void;
}) {
  const [status, setStatus] = useState<WifiTransferStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [copiedUrl, setCopiedUrl] = useState<string | null>(null);
  const [received, setReceived] = useState<ReceivedItem[]>([]);
  const importQueueRef = useRef<QueuedUpload[]>([]);
  const drainingRef = useRef(false);
  const sessionIdRef = useRef<number | null>(null);
  const activeRef = useRef(false);
  const copyTimerRef = useRef<number | null>(null);
  const onImportRef = useRef(onImportSources);
  onImportRef.current = onImportSources;

  useEffect(() => {
    let active = true;
    activeRef.current = true;
    let unlisten: (() => void) | null = null;
    sessionIdRef.current = null;

    setMobileKeepScreenOn(true);

    const drainQueue = async () => {
      if (drainingRef.current) return;
      drainingRef.current = true;
      try {
        while (active && importQueueRef.current.length > 0) {
          const item = importQueueRef.current.shift()!;
          const next = item.event;
          let shouldDiscard = true;
          try {
            const source: NativeBookSource = {
              name: next.name,
              nativePath: next.path,
              read: async () => {
                const raw = await invoke<ArrayBuffer | number[]>('wifi_transfer_take_file', { id: next.id });
                const bytes = raw instanceof ArrayBuffer ? new Uint8Array(raw) : new Uint8Array(raw);
                return new File([bytes], next.name);
              },
            };
            const result = await onImportRef.current([source]);
            if (result?.busy && item.retries < MAX_BUSY_RETRIES && active) {
              shouldDiscard = false;
              importQueueRef.current.unshift({ event: next, retries: item.retries + 1 });
              await new Promise<void>((resolve) => window.setTimeout(resolve, BUSY_RETRY_DELAY_MS));
              continue;
            }
            const succeeded = !result || (result.failed === 0 && result.imported > 0 && !result.busy);
            if (active) {
              setReceived((prev) =>
                prev.map((row) =>
                  row.id === next.id ? { ...row, status: succeeded ? 'imported' : 'failed' } : row,
                ),
              );
            }
          } catch {
            if (active) {
              setReceived((prev) =>
                prev.map((row) => (row.id === next.id ? { ...row, status: 'failed' } : row)),
              );
            }
          } finally {
            if (shouldDiscard) {
              void invoke('wifi_transfer_discard_file', { id: next.id }).catch(() => {});
            }
          }
        }
      } finally {
        drainingRef.current = false;
      }
    };

    const start = async () => {
      try {
        // Register the upload listener before starting the server so no upload event can be missed.
        const fn = await listen<WifiUploadedFileEvent>('plip:wifi-upload', (event) => {
          if (!active || !event.payload) return;
          const payload = event.payload;
          triggerHaptic('light');
          setReceived((prev) => [
            { id: payload.id, name: payload.name, size: payload.size, status: 'queued' },
            ...prev,
          ]);
          importQueueRef.current.push({ event: payload, retries: 0 });
          void drainQueue();
        });
        if (!active) {
          fn();
          return;
        }
        unlisten = fn;

        const started = await invoke<WifiTransferStatus>('wifi_transfer_start');
        if (!active) {
          void invoke('wifi_transfer_stop', { sessionId: started.sessionId }).catch(() => {});
          return;
        }
        sessionIdRef.current = started.sessionId;
        setStatus(started);
      } catch (err) {
        if (active) setError(err instanceof Error ? err.message : String(err));
      }
    };

    void start();

    return () => {
      active = false;
      activeRef.current = false;
      unlisten?.();
      setMobileKeepScreenOn(false);
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      const sid = sessionIdRef.current;
      sessionIdRef.current = null;
      if (sid !== null) {
        void invoke('wifi_transfer_stop', { sessionId: sid }).catch(() => {});
      }
    };
  }, []);

  const handleRefreshAddress = useCallback(async () => {
    if (refreshing) return;
    setRefreshing(true);
    setError(null);
    try {
      const updated = await invoke<WifiTransferStatus>('wifi_transfer_start');
      if (!activeRef.current) {
        void invoke('wifi_transfer_stop', { sessionId: updated.sessionId }).catch(() => {});
        return;
      }
      sessionIdRef.current = updated.sessionId;
      setStatus(updated);
      triggerHaptic('selection');
    } catch (err) {
      if (activeRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (activeRef.current) setRefreshing(false);
    }
  }, [refreshing]);

  const handleCopyUrl = async (url: string) => {
    const ok = await copyTextToClipboard(url);
    if (ok) {
      setCopiedUrl(url);
      triggerHaptic('selection');
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopiedUrl(null);
        copyTimerRef.current = null;
      }, 1800);
    } else {
      onToast?.(translate('复制失败'));
    }
  };

  const urls = status?.urls?.length
    ? status.urls
    : status?.url
      ? [status.url]
      : [];
  const primaryUrl = urls[0] ?? null;
  const extraUrls = urls.slice(1);

  return (
    <div className="w-full space-y-5 py-2 text-xs">
      <div className="rounded-2xl bg-[var(--plip-surface-muted)] p-5 text-center">
        <div className="mx-auto mb-2.5 grid size-11 place-items-center rounded-2xl bg-[var(--plip-accent-soft)] text-[var(--plip-accent)]">
          <Wifi className="size-5" aria-hidden="true" />
        </div>
        {error ? (
          <div className="space-y-2.5">
            <p role="alert" className="text-xs text-[var(--plip-danger)]">
              {translate('无法启动局域网传书服务：{error}', { error })}
            </p>
            <button
              type="button"
              onClick={() => void handleRefreshAddress()}
              disabled={refreshing}
              data-variant="soft"
              data-size="sm"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              <RefreshCw className={`size-3.5 ${refreshing ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
              <span>{translate('重试')}</span>
            </button>
          </div>
        ) : !status ? (
          <div className="flex items-center justify-center gap-2 py-2 text-[var(--plip-ink-muted)]">
            <LoaderCircle className="size-4 motion-safe:animate-spin" aria-hidden="true" />
            <span>{translate('正在启动局域网服务…')}</span>
          </div>
        ) : !primaryUrl ? (
          <div className="space-y-3">
            <p role="alert" className="text-[11.5px] leading-relaxed text-[var(--plip-danger)]">
              {translate('未检测到局域网 Wi-Fi 地址，请确认设备已连接 Wi-Fi 后刷新重试。')}
            </p>
            <button
              type="button"
              onClick={() => void handleRefreshAddress()}
              disabled={refreshing}
              data-variant="soft"
              data-size="sm"
              className="plip-btn plip-press-control plip-nav-hit relative"
            >
              <RefreshCw className={`size-3.5 ${refreshing ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
              <span>{translate('刷新地址')}</span>
            </button>
          </div>
        ) : (
          <>
            <p className="text-[11.5px] leading-relaxed text-[var(--plip-ink-soft)]">
              {translate('确保电脑与手机连接同一 Wi-Fi，在浏览器中打开以下地址即可拖入书籍直接导入书架：')}
            </p>
            <div className="mt-3 flex flex-wrap items-center justify-center gap-1.5">
              <code className="inline-flex h-[var(--plip-control-h-sm)] select-text items-center rounded-lg bg-[var(--plip-surface)] px-2.5 font-mono text-xs font-semibold text-[var(--plip-accent)] shadow-[var(--plip-elev-ctrl)]">
                {primaryUrl}
              </code>
              <button
                type="button"
                onClick={() => void handleCopyUrl(primaryUrl)}
                data-variant="soft"
                data-size="sm"
                className="plip-btn plip-press-control plip-nav-hit relative"
              >
                {copiedUrl === primaryUrl ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
                <span>{copiedUrl === primaryUrl ? translate('已复制') : translate('复制')}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleRefreshAddress()}
                disabled={refreshing}
                aria-label={translate('刷新地址')}
                title={translate('刷新地址')}
                data-variant="secondary"
                data-size="sm"
                data-icon-only="true"
                data-pill="true"
                className="plip-btn plip-press-control plip-nav-hit relative"
              >
                <RefreshCw className={`size-3.5 ${refreshing ? 'motion-safe:animate-spin' : ''}`} aria-hidden="true" />
              </button>
            </div>
            {extraUrls.length > 0 && (
              <div className="mt-2.5 flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-[var(--plip-ink-muted)]">
                <span>{translate('备用地址：')}</span>
                {extraUrls.map((altUrl) => (
                  <button
                    key={altUrl}
                    type="button"
                    onClick={() => void handleCopyUrl(altUrl)}
                    data-variant="secondary"
                    data-size="xs"
                    className="plip-btn plip-press-control font-mono"
                  >
                    <span>{altUrl}</span>
                    {copiedUrl === altUrl ? <Check className="size-3 text-[var(--plip-accent)]" /> : <Copy className="size-3 opacity-70" />}
                  </button>
                ))}
              </div>
            )}
            <p className="mt-2.5 text-[11px] text-[var(--plip-ink-muted)]">
              {translate('请使用 http:// 访问（不要使用 https://）；保持此窗口打开，关闭后局域网服务会自动停止。')}
            </p>
          </>
        )}
      </div>

      <div>
        <h3 className="mb-2 text-[11.5px] font-semibold text-[var(--plip-ink-muted)]">
          {translate('已接收文件（{count}）', { count: received.length })}
        </h3>
        {received.length === 0 ? (
          <p className="rounded-xl bg-[var(--plip-surface-muted)] px-3.5 py-4 text-center text-[11.5px] text-[var(--plip-ink-muted)]">
            {translate('等待浏览器上传书籍…')}
          </p>
        ) : (
          <div className="space-y-1.5">
            {received.map((item) => (
              <div
                key={item.id}
                className="flex items-center justify-between gap-2 rounded-xl bg-[var(--plip-surface-muted)] px-3 py-2"
              >
                <div className="min-w-0 flex-1">
                  <p className="font-medium text-[var(--plip-ink)] [overflow-wrap:anywhere]">{item.name}</p>
                  <p className="text-[11px] text-[var(--plip-ink-muted)] tabular-nums">
                    {formatFileSize(item.size)}
                  </p>
                </div>
                <Badge
                  tone={item.status === 'imported' ? 'success' : item.status === 'failed' ? 'danger' : 'accent'}
                  size="sm"
                  className="px-2"
                >
                  {item.status === 'imported'
                    ? translate('已导入')
                    : item.status === 'failed'
                      ? translate('导入失败')
                      : translate('导入中…')}
                </Badge>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
