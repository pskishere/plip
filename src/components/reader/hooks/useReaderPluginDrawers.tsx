import { useEffect, useMemo, useRef } from 'react';
import { translate } from '../../../lib/i18n';
import { Highlighter, Loader2, MessageSquare, RotateCcw } from '../../icons/IconfontIcons';
import { Drawer, DrawerCloseButton, DrawerHeader } from '../../common/Drawer';
import { ReaderSlideDrawer, readerDrawerHeaderPadding } from '../ReaderSlideDrawer';
import {
  resolveDrawerPluginIdsForPanel,
  resolveFailedDrawerPluginForPanel,
  useReaderDrawerSlotState,
  type LoadedReaderDrawer,
} from '../readerDrawerSlot';
import type { ActivePanel } from '../readerParts';

function ReaderDrawerLoadFallbackBody({
  kind,
  loading,
  onRetry,
  onClose,
}: {
  kind: 'notes' | 'ai';
  loading: boolean;
  onRetry: () => void;
  onClose: () => void;
}) {
  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
  if (loading) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center">
        <Loader2 className="mb-3 size-7 text-[var(--plip-accent)] motion-safe:animate-spin" aria-hidden="true" />
        <p role="status" className="text-sm text-[var(--plip-ink-soft)]">
          {translate('读取中…')}
        </p>
      </div>
    );
  }
  const Icon = kind === 'ai' ? MessageSquare : Highlighter;
  const title = kind === 'ai'
    ? (isOffline ? translate('AI 伴读需要联网使用') : translate('AI 伴读面板加载失败'))
    : translate('笔记面板加载失败');
  const description = kind === 'ai' && isOffline
    ? translate('当前处于离线状态，无法加载 AI 伴读面板。请连接网络后重试。')
    : translate('请检查网络连接后重试；恢复联网后也会自动重新加载。');

  return (
    <div role="alert" className="flex flex-1 flex-col items-center justify-center px-6 py-16 text-center">
      <Icon className="mb-3 size-8 text-[var(--plip-ink-muted)] opacity-60" aria-hidden="true" />
      <p className="text-sm font-semibold text-[var(--plip-ink)]">{title}</p>
      <p className="mt-1.5 max-w-xs text-xs leading-relaxed text-[var(--plip-ink-soft)]">
        {description}
      </p>
      <div className="mt-5 flex items-center justify-center gap-2">
        <button
          type="button"
          onClick={onRetry}
          data-variant="primary"
          data-size="md"
          className="plip-btn plip-press-control plip-nav-hit relative"
        >
          <RotateCcw className="size-3.5" aria-hidden="true" />
          <span>{translate('重试')}</span>
        </button>
        <button
          type="button"
          onClick={onClose}
          data-variant="secondary"
          data-size="md"
          className="plip-btn plip-press-control plip-nav-hit relative"
        >
          {translate('关闭')}
        </button>
      </div>
    </div>
  );
}

/**
 * Loads plugin-contributed reader drawers, retries failed chunks on open,
 * and supplies graceful offline/error fallback drawers for Notes, Thought, and AI panels.
 */
export function useReaderPluginDrawers({
  isPluginEnabled,
  activePanel,
  notesEnabled,
  canUseAi,
  thoughtOpen,
  locale,
}: {
  isPluginEnabled: (pluginId: string) => boolean;
  activePanel: ActivePanel;
  notesEnabled: boolean;
  canUseAi: boolean;
  thoughtOpen: boolean;
  locale: string;
}): readonly LoadedReaderDrawer[] {
  const {
    drawers: loadedPluginDrawers,
    failedPluginIds: failedDrawerPluginIds,
    loading: pluginDrawersLoading,
    retry: retryPluginDrawers,
  } = useReaderDrawerSlotState(isPluginEnabled);

  const hasNotesPanelDrawer = useMemo(
    () => loadedPluginDrawers.some((drawer) => drawer.id === 'notes.panel' && drawer.layer === 'panel'),
    [loadedPluginDrawers],
  );
  const hasThoughtOverlayDrawer = useMemo(
    () => loadedPluginDrawers.some((drawer) => drawer.id === 'notes.thought' && drawer.layer === 'overlay'),
    [loadedPluginDrawers],
  );
  const hasAiPanelDrawer = useMemo(
    () => loadedPluginDrawers.some((drawer) => drawer.id === 'ai.companion' && drawer.layer === 'panel'),
    [loadedPluginDrawers],
  );
  const failedNotesPluginId = useMemo(
    () => resolveFailedDrawerPluginForPanel(failedDrawerPluginIds, 'notes'),
    [failedDrawerPluginIds],
  );
  const failedThoughtPluginId = useMemo(
    () => resolveFailedDrawerPluginForPanel(failedDrawerPluginIds, 'thought'),
    [failedDrawerPluginIds],
  );
  const failedAiPluginId = useMemo(
    () => resolveFailedDrawerPluginForPanel(failedDrawerPluginIds, 'ai'),
    [failedDrawerPluginIds],
  );

  // When the user opens a plugin-backed drawer whose chunk previously failed to
  // load (e.g. opened while offline), immediately retry loading it once per open.
  const prevActivePanelRef = useRef<ActivePanel>(activePanel);
  useEffect(() => {
    const prev = prevActivePanelRef.current;
    prevActivePanelRef.current = activePanel;
    if (activePanel === prev) return;
    if (activePanel === 'notes' && notesEnabled && !hasNotesPanelDrawer) {
      if (failedNotesPluginId || !pluginDrawersLoading) {
        void retryPluginDrawers(failedNotesPluginId);
      }
    } else if (activePanel === 'ai' && canUseAi && !hasAiPanelDrawer) {
      if (failedAiPluginId || !pluginDrawersLoading) {
        void retryPluginDrawers(failedAiPluginId);
      }
    }
  }, [
    activePanel,
    canUseAi,
    failedAiPluginId,
    failedNotesPluginId,
    hasAiPanelDrawer,
    hasNotesPanelDrawer,
    notesEnabled,
    pluginDrawersLoading,
    retryPluginDrawers,
  ]);

  const prevThoughtOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = prevThoughtOpenRef.current;
    prevThoughtOpenRef.current = thoughtOpen;
    if (thoughtOpen && !wasOpen && notesEnabled && !hasThoughtOverlayDrawer) {
      if (failedThoughtPluginId || !pluginDrawersLoading) {
        void retryPluginDrawers(failedThoughtPluginId);
      }
    }
  }, [
    failedThoughtPluginId,
    hasThoughtOverlayDrawer,
    notesEnabled,
    pluginDrawersLoading,
    retryPluginDrawers,
    thoughtOpen,
  ]);

  return useMemo<readonly LoadedReaderDrawer[]>(() => {
    const fallbacks: LoadedReaderDrawer[] = [];
    if (notesEnabled && !hasNotesPanelDrawer) {
      fallbacks.push({
        id: 'notes.panel.fallback',
        pluginId: failedNotesPluginId ?? resolveDrawerPluginIdsForPanel('notes')[0] ?? 'notes',
        layer: 'panel',
        render: (session) => {
          if (!session.notesEnabled || session.activePanel !== 'notes') return null;
          return (
            <ReaderSlideDrawer
              side="right"
              label={translate('笔记与想法')}
              maxWidth="sm:max-w-[460px]"
              onClose={session.closePanel}
            >
              <div
                className={`flex items-center justify-between gap-2 px-4 sm:px-5 pb-3.5 ${readerDrawerHeaderPadding('sm:pt-4')}`}
              >
                <h3 className="truncate text-[15px] font-semibold">{translate('笔记与想法')}</h3>
                <DrawerCloseButton onClose={session.closePanel} />
              </div>
              <ReaderDrawerLoadFallbackBody
                kind="notes"
                loading={pluginDrawersLoading}
                onRetry={() => void retryPluginDrawers(failedNotesPluginId)}
                onClose={session.closePanel}
              />
            </ReaderSlideDrawer>
          );
        },
      });
    }
    if (notesEnabled && !hasThoughtOverlayDrawer) {
      fallbacks.push({
        id: 'notes.thought.fallback',
        pluginId: failedThoughtPluginId ?? resolveDrawerPluginIdsForPanel('thought')[0] ?? 'thought',
        layer: 'overlay',
        render: (session) => {
          if (!session.notesEnabled || !session.thoughtAnnotation) return null;
          return (
            <Drawer
              label={translate('笔记与想法')}
              width="sm:max-w-[460px]"
              onClose={session.closeThought}
            >
              <DrawerHeader title={translate('笔记与想法')} onClose={session.closeThought} />
              <ReaderDrawerLoadFallbackBody
                kind="notes"
                loading={pluginDrawersLoading}
                onRetry={() => void retryPluginDrawers(failedThoughtPluginId)}
                onClose={session.closeThought}
              />
            </Drawer>
          );
        },
      });
    }
    if (canUseAi && !hasAiPanelDrawer) {
      fallbacks.push({
        id: 'ai.companion.fallback',
        pluginId: failedAiPluginId ?? resolveDrawerPluginIdsForPanel('ai')[0] ?? 'ai',
        layer: 'panel',
        render: (session) => {
          if (!session.canUseAi || session.activePanel !== 'ai' || !session.currentChapter) return null;
          return (
            <ReaderSlideDrawer
              side="right"
              label={translate('AI 伴读')}
              maxWidth="sm:max-w-[460px]"
              onClose={session.closePanel}
            >
              <div
                className={`flex items-center justify-between gap-2 px-4 sm:px-5 pb-3.5 ${readerDrawerHeaderPadding('sm:pt-4')}`}
              >
                <h3 className="truncate text-[15px] font-semibold">{translate('AI 伴读')}</h3>
                <DrawerCloseButton onClose={session.closePanel} />
              </div>
              <ReaderDrawerLoadFallbackBody
                kind="ai"
                loading={pluginDrawersLoading}
                onRetry={() => void retryPluginDrawers(failedAiPluginId)}
                onClose={session.closePanel}
              />
            </ReaderSlideDrawer>
          );
        },
      });
    }
    return fallbacks.length === 0 ? loadedPluginDrawers : [...loadedPluginDrawers, ...fallbacks];
  }, [
    canUseAi,
    failedAiPluginId,
    failedNotesPluginId,
    failedThoughtPluginId,
    hasAiPanelDrawer,
    hasNotesPanelDrawer,
    hasThoughtOverlayDrawer,
    loadedPluginDrawers,
    locale,
    notesEnabled,
    pluginDrawersLoading,
    retryPluginDrawers,
  ]);
}
