import { invoke } from '@tauri-apps/api/core';
import { useEffect, useId, useRef, useState } from 'react';
import { translate } from '../../lib/i18n';
import { isIosDevice } from '../../lib/iosKeyboard';
import { triggerHaptic } from '../../lib/native/haptics';
import { isTauriApp, saveNativeBinaryFile } from '../../lib/native/tauriBridge';
import {
  exportLibraryBackup,
  restoreLibraryBackup,
  type BackupProgress,
} from '../../lib/storage/libraryBackup';
import { Switch } from '../common/Switch';
import { ChevronDown, Download, LoaderCircle } from '../icons/IconfontIcons';

function supportsNativePrivateShelfAuth(): boolean {
  return (
    isTauriApp()
    && typeof navigator !== 'undefined'
    && (isIosDevice() || navigator.userAgent.includes('Macintosh'))
  );
}

function triggerZipDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  window.setTimeout(() => {
    a.remove();
    URL.revokeObjectURL(url);
  }, 1500);
}

export function LocalBackupSettings({
  onToast,
  onLibraryRestored,
  embedded = false,
}: {
  onToast?: (message: string) => void;
  onLibraryRestored?: () => void;
  embedded?: boolean;
}) {
  const optionsId = useId();
  const [includeOriginals, setIncludeOriginals] = useState(true);
  const [includePrivate, setIncludePrivate] = useState(false);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [busyMode, setBusyMode] = useState<'export' | 'restore' | null>(null);
  const [progress, setProgress] = useState<BackupProgress | null>(null);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!supportsNativePrivateShelfAuth()) return;
    const onLock = () => setIncludePrivate(false);
    window.addEventListener('plip:lock-private-shelf', onLock);
    return () => window.removeEventListener('plip:lock-private-shelf', onLock);
  }, []);

  const handleExport = async () => {
    if (busyMode) return;
    triggerHaptic('selection');
    setBusyMode('export');
    setStatusNotice(null);
    let unlockedPrivateForExport = false;
    let lockedDuringExport = false;
    const onLockDuringExport = () => {
      lockedDuringExport = true;
    };
    try {
      if (includePrivate && supportsNativePrivateShelfAuth()) {
        const authResult = await invoke<string>('ios_unlock_private_shelf', {
          reason: translate('验证身份以导出私密书架内容。'),
        }).catch(() => 'failed');
        if (authResult !== 'unlocked') {
          if (authResult === 'unavailable') {
            onToast?.(translate('请先在系统设置中启用设备密码，再解锁私密书架。'));
          } else if (authResult !== 'cancelled') {
            onToast?.(translate('未能解锁私密书架，请重试。'));
          }
          return;
        }
        unlockedPrivateForExport = true;
        window.addEventListener('plip:lock-private-shelf', onLockDuringExport);
      }

      setProgress({ stage: 'reading', percent: 5 });
      const result = await exportLibraryBackup({
        includeOriginals,
        includePrivate,
        onProgress: setProgress,
      });
      if (lockedDuringExport) return;
      const bytes = new Uint8Array(await result.blob.arrayBuffer());
      const nativeOutcome = await saveNativeBinaryFile(result.fileName, bytes, ['zip']);
      if (nativeOutcome === 'cancelled') return;
      if (nativeOutcome === 'unavailable') {
        triggerZipDownload(result.blob, result.fileName);
      }
      triggerHaptic('success');
      const missingMediaCount = (result.warnings ?? []).filter(
        (warning) => warning.startsWith('MEDIA_FILE_OMITTED:') || warning.startsWith('MEDIA_FILE_MISSING:'),
      ).length;
      if (missingMediaCount > 0) {
        const exportNotice = translate(
          '已导出整库备份（{books} 本书、{notes} 条笔记），{media} 个本地媒体仅含书目与字幕',
          {
            books: result.manifest.counts.books,
            notes: result.manifest.counts.annotations,
            media: missingMediaCount,
          },
        );
        setStatusNotice(exportNotice);
        onToast?.(exportNotice);
      } else {
        onToast?.(
          translate('已导出整库备份（{books} 本书、{notes} 条笔记）', {
            books: result.manifest.counts.books,
            notes: result.manifest.counts.annotations,
          }),
        );
      }
    } catch (error) {
      if (error instanceof Error && error.message === 'PRIVATE_BACKUP_AUTH_CANCELLED') {
        return;
      }
      onToast?.(translate('备份导出失败，请重试。'));
    } finally {
      if (unlockedPrivateForExport) {
        window.removeEventListener('plip:lock-private-shelf', onLockDuringExport);
        void invoke('ios_lock_private_shelf').catch(() => {});
      }
      setBusyMode(null);
      setProgress(null);
    }
  };

  const handleRestoreFile = async (file: File | undefined) => {
    if (!file || busyMode) return;
    setBusyMode('restore');
    setStatusNotice(null);
    setProgress({ stage: 'reading', percent: 5 });
    try {
      const summary = await restoreLibraryBackup(file, {
        onProgress: setProgress,
      });
      const skipped = summary.booksSkipped ?? 0;
      const restoreWarnings = summary.warnings ?? [];
      const privacyPreservedCount = restoreWarnings.filter((warning) =>
        warning.startsWith('PRIVACY_STATUS_PRESERVED:'),
      ).length;
      const missingMediaCount = restoreWarnings.filter((warning) =>
        warning.startsWith('MEDIA_FILE_MISSING:'),
      ).length;

      if (summary.booksRestored > 0 || summary.annotationsRestored > 0 || skipped === 0) {
        triggerHaptic('success');
      }
      const warningNotes: string[] = [];
      if (privacyPreservedCount > 0) {
        warningNotes.push(translate('已保留 {count} 本书的本地私密状态', { count: privacyPreservedCount }));
      }
      if (missingMediaCount > 0) {
        warningNotes.push(
          translate('{count} 个本地媒体仅恢复书目与字幕（不含媒体文件）', { count: missingMediaCount }),
        );
      }
      const baseToast = skipped > 0
        ? translate('已从备份恢复 {books} 本书与 {notes} 条笔记，跳过 {skipped} 本不完整或冲突书籍', {
            books: summary.booksRestored,
            notes: summary.annotationsRestored,
            skipped,
          })
        : translate('已从备份恢复 {books} 本书与 {notes} 条笔记', {
            books: summary.booksRestored,
            notes: summary.annotationsRestored,
          });
      if (warningNotes.length > 0) {
        setStatusNotice(warningNotes.join(' · '));
      }
      onToast?.(baseToast);
      if (
        summary.booksRestored > 0
        || summary.annotationsRestored > 0
        || summary.bookmarksRestored > 0
        || summary.collectionsRestored > 0
        || summary.fontsRestored > 0
        || summary.originalsRestored > 0
      ) {
        onLibraryRestored?.();
      }
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      if (code === 'INVALID_BACKUP_ARCHIVE' || code === 'UNSUPPORTED_BACKUP_VERSION') {
        onToast?.(translate('备份文件格式无效或版本不受支持。'));
      } else {
        onToast?.(translate('恢复备份失败，请重试。'));
      }
    } finally {
      setBusyMode(null);
      setProgress(null);
    }
  };

  const percent = Math.max(0, Math.min(100, Math.round(progress?.percent ?? 0)));
  const optionSummary = [
    includeOriginals ? translate('含原文件') : null,
    includePrivate ? translate('含私密书架') : null,
  ].filter(Boolean).join(' · ') || translate('仅书库记录');

  return (
    <section
      aria-labelledby="profile-backup-title"
      className={
        embedded
          ? 'grid grid-cols-1 min-w-0 content-start gap-1.5'
          : 'plip-settings-card grid grid-cols-1 min-w-0 content-start gap-2 py-3'
      }
    >
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-2 py-0.5">
        <div className="flex min-w-0 items-center gap-[var(--plip-settings-column-gap)]">
          <Download aria-hidden="true" className="plip-settings-row-icon shrink-0" />
          <h2 id="profile-backup-title" className="plip-settings-row-label min-w-0 truncate">
            {translate('本地备份')}
          </h2>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={busyMode !== null}
            onClick={() => fileInputRef.current?.click()}
            data-variant="secondary"
            data-size="sm"
            className="plip-btn plip-press-control plip-nav-hit relative gap-1 whitespace-nowrap"
          >
            {busyMode === 'restore' && (
              <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden="true" />
            )}
            <span>{translate('恢复')}</span>
          </button>
          <button
            type="button"
            disabled={busyMode !== null}
            onClick={() => void handleExport()}
            data-variant="soft"
            data-size="sm"
            className="plip-btn plip-press-control plip-nav-hit relative gap-1 whitespace-nowrap"
          >
            {busyMode === 'export' && (
              <LoaderCircle className="size-3 motion-safe:animate-spin" aria-hidden="true" />
            )}
            <span>{translate('导出')}</span>
          </button>
        </div>
      </div>

      {busyMode !== null && (
        <div className={`space-y-1.5 ${embedded ? 'pl-[calc(var(--plip-settings-icon-size)+var(--plip-settings-column-gap))]' : ''}`}>
          <p role="status" aria-live="polite" className="text-xs leading-relaxed text-[var(--plip-ink-soft)]">
            {translate(busyMode === 'export' ? '正在打包备份… {percent}%' : '正在恢复数据… {percent}%', {
              percent,
            })}
          </p>
          <div className="plip-set-prog">
            <div
              className="transition-[width] duration-200"
              style={{ width: `${Math.max(4, percent)}%` }}
            />
          </div>
        </div>
      )}

      <div className={embedded ? 'pl-[calc(var(--plip-settings-icon-size)+var(--plip-settings-column-gap))]' : ''}>
        <button
          type="button"
          aria-expanded={optionsOpen}
          aria-controls={optionsId}
          onClick={() => {
            triggerHaptic('selection');
            setOptionsOpen((open) => !open);
          }}
          className="plip-collapse-trigger plip-nav-hit relative !w-auto max-w-full gap-1.5 py-0.5 text-xs text-[var(--plip-ink-muted)] hover:text-[var(--plip-ink-soft)]"
        >
          <span className="break-words">{`${translate('导出选项')} · ${optionSummary}`}</span>
          <span className="plip-collapse-chev" aria-hidden="true">
            <ChevronDown className="size-3" />
          </span>
        </button>

        <div
          id={optionsId}
          data-open={optionsOpen ? 'true' : undefined}
          inert={!optionsOpen || undefined}
          className="plip-collapse-body"
        >
          <div className="plip-collapse-inner">
            <div className="grid gap-1 pt-1.5">
              <label className="flex min-h-8 cursor-pointer items-center justify-between gap-3 pointer-coarse:min-h-9">
                <span className="plip-set-subhead min-w-0">
                  {translate('包含原文件')}
                </span>
                <Switch
                  checked={includeOriginals}
                  disabled={busyMode !== null}
                  onCheckedChange={setIncludeOriginals}
                />
              </label>

              <label className="flex min-h-8 cursor-pointer items-center justify-between gap-3 pointer-coarse:min-h-9">
                <span className="plip-set-subhead min-w-0">
                  {translate('包含私密书架内容')}
                </span>
                <Switch
                  checked={includePrivate}
                  disabled={busyMode !== null}
                  onCheckedChange={setIncludePrivate}
                />
              </label>
            </div>
          </div>
        </div>
      </div>

      {busyMode === null && statusNotice && (
        <p
          role="status"
          aria-live="polite"
          className={`text-xs leading-relaxed text-[var(--plip-ink-soft)] ${
            embedded ? 'pl-[calc(var(--plip-settings-icon-size)+var(--plip-settings-column-gap))]' : ''
          }`}
        >
          {statusNotice}
        </p>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          void handleRestoreFile(file);
        }}
      />
    </section>
  );
}
