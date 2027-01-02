import { useEffect, useState } from 'react';
import {
  parsePlipUiSpec,
  type PlipUiAction,
  type PlipUiSpec,
} from '../../core/plugins/declarativeUi';
import type {
  DeclarativeCardRequest,
  DeclarativeCardSurface,
} from '../../core/plugins/sourceProtocol';
import { getLocale } from '../../lib/i18n';
import type {
  AgentSourcePluginBridge,
  AgentSourcePluginInfo,
} from '../../lib/native/agentSourcePlugins';
import { Layers } from '../icons/IconfontIcons';
import { Badge } from './Badge';
import { DeclarativeUiRenderer } from './DeclarativeUiRenderer';
import { PluginErrorBoundary } from './PluginErrorBoundary';

/**
 * Compile-time App Store guard: folds to `false` in `--mode app-store` so
 * Vite/Rolldown dead-code eliminates the lazy external plugin bridge import.
 */
const EXTERNAL_DECLARATIVE_UI_ENABLED =
  typeof import.meta.env === 'undefined' || import.meta.env.MODE !== 'app-store';

const DEFAULT_CARD_TIMEOUT_MS = 4_000;
const MIN_CARD_TIMEOUT_MS = 10;
const MAX_CARD_TIMEOUT_MS = 15_000;
const MAX_CARD_TITLE_LEN = 240;
const MAX_RENDERED_PLUGIN_CARDS = 12;

export type DeclarativeUiCardBridge = Pick<
  AgentSourcePluginBridge,
  'listDeclarativeUiPlugins' | 'renderDeclarativeCard'
>;

export interface LoadedPluginDeclarativeCard {
  pluginId: string;
  pluginName: string;
  title?: string;
  spec: PlipUiSpec;
}

export interface LoadDeclarativePluginCardsOptions {
  surface: DeclarativeCardSurface;
  query?: string;
  text?: string;
  bookTitle?: string;
  chapterTitle?: string;
  locale?: string;
  isPrivateContext?: boolean;
  bridge?: DeclarativeUiCardBridge;
  signal?: AbortSignal;
  /** Per-plugin execution timeout in ms (clamped to 10..15000, default 4000ms). */
  timeoutMs?: number;
}

export interface PluginDeclarativeCardHostProps {
  surface: Extract<DeclarativeCardSurface, 'reader-selection' | 'library-panel'>;
  query?: string;
  text?: string;
  bookTitle?: string;
  chapterTitle?: string;
  locale?: string;
  isPrivateContext?: boolean;
  onAction?: (action: PlipUiAction, card: LoadedPluginDeclarativeCard) => void;
  bridge?: DeclarativeUiCardBridge;
  className?: string;
}

function safeHostLocale(explicitLocale?: string): string {
  if (typeof explicitLocale === 'string' && explicitLocale.trim()) {
    return explicitLocale.trim();
  }
  try {
    return getLocale();
  } catch {
    return 'en';
  }
}

function sanitizeCardTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]+/g, '')
    .replace(/[\r\n\t]+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= MAX_CARD_TITLE_LEN) return cleaned;
  return Array.from(cleaned).slice(0, MAX_CARD_TITLE_LEN).join('').trim() || undefined;
}

function clampTimeoutMs(raw?: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    return DEFAULT_CARD_TIMEOUT_MS;
  }
  return Math.min(MAX_CARD_TIMEOUT_MS, Math.max(MIN_CARD_TIMEOUT_MS, Math.floor(raw)));
}

function raceWithBoundedTimeout<T>(
  task: () => Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ ok: true; value: T } | { ok: false }> {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false });
  }
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const finish = (outcome: { ok: true; value: T } | { ok: false }) => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
      resolve(outcome);
    };

    const onAbort = () => finish({ ok: false });

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => finish({ ok: false }), timeoutMs);
    const maybeUnref = (timer as unknown as { unref?: () => void }).unref;
    if (typeof maybeUnref === 'function') {
      maybeUnref.call(timer);
    }

    Promise.resolve()
      .then(task)
      .then(
        (value) => finish({ ok: true, value }),
        () => finish({ ok: false }),
      );
  });
}

async function resolveDefaultBridge(): Promise<DeclarativeUiCardBridge | null> {
  if (typeof import.meta.env === 'undefined' || import.meta.env.MODE !== 'app-store') {
    const { createDefaultAgentSourcePluginBridge } = await import(
      '../../lib/native/agentSourcePlugins'
    );
    return createDefaultAgentSourcePluginBridge();
  }
  return null;
}

/**
 * Pure host loader for sandboxed `'declarative-ui'` `.plipx` plugins.
 *
 * - Returns `[]` immediately in `app-store` builds, private contexts, or aborted calls.
 * - Lazily resolves `createDefaultAgentSourcePluginBridge()` only outside `app-store`.
 * - Invokes each enabled `'declarative-ui'` plugin in parallel with bounded timeout and
 *   strict per-plugin error isolation.
 * - Defense-in-depth re-validates every returned `spec` through `parsePlipUiSpec`.
 */
export async function loadDeclarativePluginCards(
  options: LoadDeclarativePluginCardsOptions,
): Promise<LoadedPluginDeclarativeCard[]> {
  if (!EXTERNAL_DECLARATIVE_UI_ENABLED || options.isPrivateContext === true || options.signal?.aborted) {
    return [];
  }

  let bridge: DeclarativeUiCardBridge | null = options.bridge ?? null;
  if (!bridge) {
    try {
      bridge = await resolveDefaultBridge();
    } catch {
      return [];
    }
  }

  if (
    !bridge
    || typeof bridge.listDeclarativeUiPlugins !== 'function'
    || typeof bridge.renderDeclarativeCard !== 'function'
    || options.signal?.aborted
  ) {
    return [];
  }

  const timeoutMs = clampTimeoutMs(options.timeoutMs);
  const listOutcome = await raceWithBoundedTimeout(
    () => bridge!.listDeclarativeUiPlugins!(),
    timeoutMs,
    options.signal,
  );
  if (!listOutcome.ok || !Array.isArray(listOutcome.value) || options.signal?.aborted) {
    return [];
  }

  const validPlugins = listOutcome.value
    .filter((plugin): plugin is AgentSourcePluginInfo =>
      Boolean(
        plugin
        && typeof plugin.id === 'string'
        && plugin.id.trim().length > 0
        && plugin.hasDeclarativeUi !== false,
      ),
    )
    .slice(0, MAX_RENDERED_PLUGIN_CARDS);

  if (validPlugins.length === 0) {
    return [];
  }

  const locale = safeHostLocale(options.locale);
  const request: DeclarativeCardRequest = {
    surface: options.surface,
    ...(options.query?.trim() ? { query: options.query.trim() } : {}),
    ...(options.text?.trim() ? { text: options.text.trim() } : {}),
    ...(options.bookTitle?.trim() ? { bookTitle: options.bookTitle.trim() } : {}),
    ...(options.chapterTitle?.trim() ? { chapterTitle: options.chapterTitle.trim() } : {}),
    ...(locale ? { locale } : {}),
  };

  const renderDeclarativeCard = bridge.renderDeclarativeCard;

  const settled = await Promise.all(
    validPlugins.map(async (plugin): Promise<LoadedPluginDeclarativeCard | null> => {
      const pluginId = plugin.id.trim();
      const outcome = await raceWithBoundedTimeout(
        () => renderDeclarativeCard(pluginId, request),
        timeoutMs,
        options.signal,
      );
      if (!outcome.ok || options.signal?.aborted) {
        return null;
      }

      const raw = outcome.value;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
      }

      const parsed = parsePlipUiSpec(raw.spec);
      if (!parsed.ok) {
        return null;
      }

      const title = sanitizeCardTitle(raw.title);
      const pluginName =
        typeof plugin.name === 'string' && plugin.name.trim()
          ? plugin.name.trim()
          : pluginId;

      return {
        pluginId,
        pluginName,
        ...(title ? { title } : {}),
        spec: parsed.spec,
      };
    }),
  );

  if (options.signal?.aborted) {
    return [];
  }

  return settled.filter((card): card is LoadedPluginDeclarativeCard => card !== null);
}

function PluginDeclarativeCardHostInner({
  surface,
  query,
  text,
  bookTitle,
  chapterTitle,
  locale,
  onAction,
  bridge,
  className = '',
}: Omit<PluginDeclarativeCardHostProps, 'isPrivateContext'>) {
  const requestKey = `${surface}\0${query ?? ''}\0${text ?? ''}\0${bookTitle ?? ''}\0${chapterTitle ?? ''}\0${locale ?? ''}`;
  const [loadedState, setLoadedState] = useState<{
    requestKey: string;
    cards: LoadedPluginDeclarativeCard[];
  }>({ requestKey: '', cards: [] });

  useEffect(() => {
    const controller = new AbortController();
    let active = true;

    void loadDeclarativePluginCards({
      surface,
      query,
      text,
      bookTitle,
      chapterTitle,
      locale,
      bridge,
      signal: controller.signal,
    }).then((cards) => {
      if (!active || controller.signal.aborted) return;
      setLoadedState({ requestKey, cards });
    });

    return () => {
      active = false;
      controller.abort();
    };
  }, [surface, query, text, bookTitle, chapterTitle, locale, bridge, requestKey]);

  const cards = loadedState.requestKey === requestKey ? loadedState.cards : [];
  if (cards.length === 0) {
    return null;
  }

  return (
    <div
      className={`min-w-0 max-w-full space-y-2.5 ${className}`.trim()}
      data-plugin-card-surface={surface}
    >
      {cards.map((card) => {
        const rootCardTitle =
          card.spec.root.type === 'card' ? card.spec.root.title?.trim() : undefined;
        const showOuterTitle = Boolean(card.title && card.title !== rootCardTitle);

        return (
          <PluginErrorBoundary
            key={card.pluginId}
            pluginId={card.pluginId}
            pluginName={card.pluginName}
            variant="section"
            resetKey={requestKey}
          >
            <div
              className="min-w-0 max-w-full space-y-1.5"
              data-plugin-card-id={card.pluginId}
            >
              <div className="flex flex-wrap items-center justify-between gap-2 px-0.5">
                {showOuterTitle ? (
                  <span className="min-w-0 break-words text-[11.5px] font-medium text-[var(--plip-ink-muted)]">
                    {card.title}
                  </span>
                ) : (
                  <span aria-hidden="true" />
                )}
                <Badge
                  tone="neutral"
                  size="sm"
                  className="shrink-0 text-[10.5px] text-[var(--plip-ink-muted)]"
                  title={card.pluginName}
                >
                  <Layers className="size-3 shrink-0 opacity-75" />
                  <span>{card.pluginName}</span>
                </Badge>
              </div>
              <DeclarativeUiRenderer
                spec={card.spec}
                onAction={onAction ? (action) => onAction(action, card) : undefined}
              />
            </div>
          </PluginErrorBoundary>
        );
      })}
    </div>
  );
}

/**
 * App-Store-safe host container for sandboxed `'declarative-ui'` `.plipx` cards.
 *
 * Renders nothing (`null`) in `app-store` builds, private contexts, or whenever no
 * installed `'declarative-ui'` plugin produces a valid card (zero UI clutter).
 */
export function PluginDeclarativeCardHost(props: PluginDeclarativeCardHostProps) {
  if (!EXTERNAL_DECLARATIVE_UI_ENABLED || props.isPrivateContext) {
    return null;
  }
  const { isPrivateContext: _ignored, ...rest } = props;
  return <PluginDeclarativeCardHostInner {...rest} />;
}
