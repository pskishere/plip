import { Fragment, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import {
  createPhonicsAudioController,
  type PhonicsBlendStep,
} from '../../lib/audio/phonicsAudio';
import { localizeLabel, translate, useLocale } from '../../lib/i18n';
import {
  analyzeEnglishWordPhonics,
  analyzeEnglishWordPhonicsAsync,
  extractSingleEnglishWord,
  getPhonicsRuleTagLabel,
  isEnglishPhonicsReady,
  subscribeEnglishPhonicsReady,
} from '../../lib/text/englishPhonics';
import type {
  EnglishWordPhonics,
  PhonicsBreakdownCardProps,
  PhonicsChunk,
  PhonicsSyllable,
} from '../../lib/text/englishPhonicsTypes';
import { ChevronDown, Play, Square, Volume2 } from '../icons/IconfontIcons';

type PhonicsNotation = 'ipa' | 'respelling';
type BlendStep = PhonicsBlendStep;

const NOTATION_STORAGE_KEY = 'plip.phonics-notation';
const notationListeners = new Set<() => void>();

function readStoredNotation(): PhonicsNotation {
  try {
    const raw = window.localStorage.getItem(NOTATION_STORAGE_KEY);
    if (raw === 'respelling' || raw === 'ipa') return raw;
  } catch {
    // Restricted storage falls back to in-memory default.
  }
  return 'ipa';
}

let currentNotation: PhonicsNotation = typeof window !== 'undefined' ? readStoredNotation() : 'ipa';

function setStoredNotation(next: PhonicsNotation) {
  if (next === currentNotation) return;
  currentNotation = next;
  try {
    window.localStorage.setItem(NOTATION_STORAGE_KEY, next);
  } catch {
    // Ignore storage write errors in restricted webviews.
  }
  for (const listener of notationListeners) listener();
}

function subscribeNotation(listener: () => void) {
  notationListeners.add(listener);
  return () => notationListeners.delete(listener);
}

function usePhonicsNotation(): [PhonicsNotation, (next: PhonicsNotation) => void] {
  const value = useSyncExternalStore<PhonicsNotation>(
    subscribeNotation,
    () => currentNotation,
    () => 'ipa',
  );
  return [value, setStoredNotation];
}

function formatChunkSubLabel(chunk: PhonicsChunk, notation: PhonicsNotation): string {
  if (chunk.kind === 'silent') return '—';
  if (notation === 'ipa') return chunk.ipa || '—';
  return chunk.respelling || chunk.ipa || '—';
}

function formatSyllableSubLabel(syllable: PhonicsSyllable, notation: PhonicsNotation): string {
  if (notation === 'ipa') return syllable.ipa || syllable.text;
  return syllable.respelling || syllable.ipa || syllable.text;
}

const DYNAMIC_PHONICS_RULES: ReadonlyArray<{
  re: RegExp;
  format: (m: RegExpMatchArray) => string;
}> = [
  { re: /^静音 ([a-z]+)$/, format: (m) => translate('静音 {letter}', { letter: m[1] }) },
  { re: /^该词拼写中的字母 ([a-z]+) 在实际发音中静音不读$/, format: (m) => translate('该词拼写中的字母 {g} 在实际发音中静音不读', { g: m[1] }) },
  { re: /^此处 sc 合并发 \/([^/]+)\/ 音（c 不另发 \/k\/）$/, format: (m) => translate('此处 sc 合并发 /{ipa}/ 音（c 不另发 /k/）', { ipa: m[1] }) },
  { re: /^([a-z]+) 在元音前发生腭化，合读为 \/([^/]+)\/$/, format: (m) => translate('{g} 在元音前发生腭化，合读为 /{ipa}/', { g: m[1], ipa: m[2] }) },
  { re: /^字母组合 ([a-z]+) 在此处发特殊音 \/([^/]+)\/$/, format: (m) => translate('字母组合 {g} 在此处发特殊音 /{ipa}/', { g: m[1], ipa: m[2] }) },
  { re: /^高频名词后缀 -sion 固定弱读为 \/([^/]+)\/$/, format: (m) => translate('高频名词后缀 -sion 固定弱读为 /{ipa}/', { ipa: m[1] }) },
  { re: /^高频形容词后缀 -([a-z]+) 固定弱读为 \/ʃəs\/，可整体拼记$/, format: (m) => translate('高频形容词后缀 -{g} 固定弱读为 /ʃəs/，可整体拼记', { g: m[1] }) },
  { re: /^高频形容词后缀 -([a-z]+) 固定弱读为 \/ʃəl\/$/, format: (m) => translate('高频形容词后缀 -{g} 固定弱读为 /ʃəl/', { g: m[1] }) },
  { re: /^元音受后面 r 影响形成 R 控元音，合读为 \/([^/]+)\/$/, format: (m) => translate('元音受后面 r 影响形成 R 控元音，合读为 /{ipa}/', { ipa: m[1] }) },
  { re: /^元音组合 ([a-z]+) 在此处合读为 \/([^/]+)\/$/, format: (m) => translate('元音组合 {g} 在此处合读为 /{ipa}/', { g: m[1], ipa: m[2] }) },
];

function localizePhonicsText(text: string): string {
  const direct = localizeLabel(text);
  if (direct !== text) return direct;
  for (const rule of DYNAMIC_PHONICS_RULES) {
    const match = text.match(rule.re);
    if (match) return rule.format(match);
  }
  return text;
}

export function PhonicsBreakdownCard({
  term,
  phonics: providedPhonics,
  variant = 'drawer',
  isPrivate,
  onPauseListening,
  onToast,
}: PhonicsBreakdownCardProps) {
  // Subscribe to locale changes so translate()/localizeLabel() stay live.
  useLocale();
  const [notation, setNotation] = usePhonicsNotation();
  const singleWord = useMemo(() => extractSingleEnglishWord(term), [term]);

  const [loadedState, setLoadedState] = useState<{
    word: string | null;
    data: EnglishWordPhonics | null;
  }>({ word: null, data: null });

  const syncFallback = useMemo<EnglishWordPhonics | null>(
    () =>
      providedPhonics === undefined && singleWord && isEnglishPhonicsReady()
        ? analyzeEnglishWordPhonics(singleWord)
        : null,
    [providedPhonics, singleWord],
  );

  useEffect(() => {
    if (providedPhonics !== undefined) return;
    if (!singleWord) {
      setLoadedState({ word: null, data: null });
      return;
    }

    let alive = true;
    void analyzeEnglishWordPhonicsAsync(singleWord)
      .then((res: EnglishWordPhonics | null) => {
        if (alive) setLoadedState({ word: singleWord, data: res });
      })
      .catch(() => {
        if (alive) setLoadedState({ word: singleWord, data: null });
      });

    const unsub = subscribeEnglishPhonicsReady(() => {
      if (!alive) return;
      setLoadedState({ word: singleWord, data: analyzeEnglishWordPhonics(singleWord) });
    });

    return () => {
      alive = false;
      unsub();
    };
  }, [providedPhonics, singleWord]);

  const data = useMemo<EnglishWordPhonics | null>(() => {
    if (!singleWord) return null;
    if (providedPhonics !== undefined) return providedPhonics;
    return (loadedState.word === singleWord ? loadedState.data : null) ?? syncFallback;
  }, [loadedState, providedPhonics, singleWord, syncFallback]);

  const onPauseListeningRef = useRef(onPauseListening);
  onPauseListeningRef.current = onPauseListening;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;

  const controllerRef = useRef<ReturnType<typeof createPhonicsAudioController> | null>(null);
  function getAudioController() {
    if (!controllerRef.current) {
      controllerRef.current = createPhonicsAudioController({
        onPauseListening: () => onPauseListeningRef.current?.(),
        onError: (msg: string) => onToastRef.current?.(msg),
      });
    }
    return controllerRef.current;
  }

  const playSeqRef = useRef(0);
  const [blendStep, setBlendStep] = useState<BlendStep>({ type: 'idle' });
  const [activeExample, setActiveExample] = useState<string | null>(null);
  const [expandedInsights, setExpandedInsights] = useState(false);

  // Stop active playback and reset transient visual states when switching words or unmounting.
  useEffect(() => {
    playSeqRef.current += 1;
    controllerRef.current?.stop();
    setBlendStep({ type: 'idle' });
    setActiveExample(null);
    setExpandedInsights(false);
  }, [singleWord]);

  useEffect(() => {
    return () => {
      playSeqRef.current += 1;
      controllerRef.current?.stop();
    };
  }, []);

  if (!singleWord || !data || data.syllables.length === 0) {
    return null;
  }

  const isCompact = variant === 'compact';
  const isBlending = blendStep.type !== 'idle';
  const activeSyllableIndex = blendStep.type === 'syllable' ? blendStep.index : null;
  const blendingWord = blendStep.type === 'word';

  const handleToggleBlend = () => {
    const controller = getAudioController();
    if (isBlending) {
      playSeqRef.current += 1;
      controller.stop();
      setBlendStep({ type: 'idle' });
      return;
    }
    const seq = ++playSeqRef.current;
    setActiveExample(null);
    void controller
      .playBlend(data, {
        isPrivate,
        onStep: (step: BlendStep) => {
          if (playSeqRef.current === seq) {
            setBlendStep(step);
          }
        },
      })
      .finally(() => {
        if (playSeqRef.current === seq) {
          setBlendStep({ type: 'idle' });
        }
      });
  };

  const handlePlayExample = (exampleWord: string) => {
    const controller = getAudioController();
    const seq = ++playSeqRef.current;
    setBlendStep({ type: 'idle' });
    setActiveExample(exampleWord);
    void controller
      .playWord(exampleWord, { isPrivate })
      .finally(() => {
        if (playSeqRef.current === seq) {
          setActiveExample(null);
        }
      });
  };

  const collapsedLimit = isCompact ? 1 : 3;
  const visibleInsights = expandedInsights
    ? data.insights
    : data.insights.slice(0, collapsedLimit);
  const hiddenInsightCount = Math.max(0, data.insights.length - collapsedLimit);

  return (
    <div
      className={`plip-phonics-card ${isCompact ? 'plip-phonics-card-compact' : 'plip-phonics-card-drawer'}`}
      data-variant={variant}
    >
      {/* Header Row */}
      <div className="plip-phonics-header">
        <div className="plip-phonics-title-group">
          <span className="plip-phonics-title">{translate('自然拼读')}</span>
          {data.source === 'heuristic' && (
            <span className="plip-phonics-source-pill">{translate('规则推导')}</span>
          )}
        </div>

        <div className="plip-phonics-controls">
          <div
            role="group"
            aria-label={translate('注音方式')}
            className="plip-phonics-toggle"
          >
            <button
              type="button"
              aria-pressed={notation === 'ipa'}
              onClick={() => setNotation('ipa')}
              className={`plip-phonics-toggle-btn ${notation === 'ipa' ? 'is-active' : ''}`}
            >
              IPA
            </button>
            <button
              type="button"
              aria-pressed={notation === 'respelling'}
              onClick={() => setNotation('respelling')}
              className={`plip-phonics-toggle-btn ${notation === 'respelling' ? 'is-active' : ''}`}
            >
              {translate('直觉拼读')}
            </button>
          </div>

          <button
            type="button"
            onClick={handleToggleBlend}
            aria-pressed={isBlending}
            aria-label={isBlending ? translate('停止拼读') : translate('慢速拼读')}
            className={`plip-press-control plip-nav-hit relative plip-phonics-blend-btn ${isBlending ? 'is-active' : ''}`}
          >
            {isBlending ? (
              <Square className="size-2.5 fill-current" aria-hidden="true" />
            ) : (
              <Play className="size-2.5 fill-current" aria-hidden="true" />
            )}
            <span>{translate('慢速拼读')}</span>
          </button>
        </div>
      </div>

      {/* Syllable & Grapheme Tile Strip */}
      <div
        className={`plip-phonics-strip ${blendingWord ? 'is-blending-word' : ''}`}
        lang="en"
      >
        {data.syllables.map((syllable, sIdx) => {
          const isSyllablePlaying = activeSyllableIndex === sIdx;
          const stressClass =
            syllable.stress === 1
              ? 'is-primary-stress'
              : syllable.stress === 2
                ? 'is-secondary-stress'
                : 'is-unstressed';

          return (
            <Fragment key={`${syllable.text}-${sIdx}`}>
              {sIdx > 0 && (
                <span className="plip-phonics-dot" aria-hidden="true">
                  ·
                </span>
              )}
              <div
                className={`plip-phonics-syllable ${stressClass} ${isSyllablePlaying ? 'is-playing' : ''}`}
              >
                <div className="plip-phonics-chunks">
                  {syllable.chunks.map((chunk, cIdx) => {
                    const chunkKey = `${sIdx}:${cIdx}`;
                    const subLabel = formatChunkSubLabel(chunk, notation);
                    const chunkClass = `plip-phonics-chunk plip-phonics-chunk-${chunk.kind}`;

                    if (chunk.kind === 'silent') {
                      return (
                        <span
                          key={chunkKey}
                          className={chunkClass}
                          title={chunk.ruleLabel ? localizePhonicsText(chunk.ruleLabel) : translate('静音字母')}
                          aria-label={`${chunk.grapheme} (${translate('静音字母')})`}
                        >
                          <span className="plip-phonics-grapheme">{chunk.grapheme}</span>
                          <span className="plip-phonics-phoneme">{subLabel}</span>
                        </span>
                      );
                    }

                    return (
                      <span
                        key={chunkKey}
                        title={chunk.ruleLabel ? localizePhonicsText(chunk.ruleLabel) : undefined}
                        className={chunkClass}
                      >
                        <span className="plip-phonics-grapheme">{chunk.grapheme}</span>
                        <span
                          className={`plip-phonics-phoneme ${notation === 'ipa' ? 'is-ipa' : 'is-respelling'}`}
                        >
                          {subLabel}
                        </span>
                      </span>
                    );
                  })}
                </div>

                <div className="plip-phonics-syl-footer">
                  {notation === 'ipa' && data.syllables.length > 1 && syllable.stress === 1 && (
                    <span className="plip-phonics-stress-mark is-primary" aria-hidden="true">
                      ˈ
                    </span>
                  )}
                  {notation === 'ipa' && data.syllables.length > 1 && syllable.stress === 2 && (
                    <span className="plip-phonics-stress-mark is-secondary" aria-hidden="true">
                      ˌ
                    </span>
                  )}
                  <span
                    className={`plip-phonics-syl-label ${notation === 'ipa' ? 'is-ipa' : 'is-respelling'}`}
                  >
                    {formatSyllableSubLabel(syllable, notation)}
                  </span>
                </div>
              </div>
            </Fragment>
          );
        })}
      </div>

      {/* Adult Memory Insights */}
      {visibleInsights.length > 0 && (
        <div className="plip-phonics-insights">
          {visibleInsights.map((insight) => (
            <div key={insight.id} className="plip-phonics-insight">
              <div className="plip-phonics-insight-head">
                <span className="plip-phonics-pattern">
                  {localizePhonicsText(insight.pattern)}
                </span>
                {!isCompact && (
                  <span className="plip-phonics-tag">
                    {localizeLabel(getPhonicsRuleTagLabel(insight.tag))}
                  </span>
                )}
              </div>

              <p className="plip-phonics-insight-summary">
                {localizePhonicsText(insight.summary)}
              </p>

              {insight.examples.length > 0 && (
                <div className="plip-phonics-examples">
                  <Volume2
                    className="plip-phonics-examples-icon size-2.5 shrink-0"
                    aria-hidden="true"
                  />
                  {insight.examples.map((example, eIdx) => {
                    const playingExample = activeExample === example;
                    return (
                      <Fragment key={`${insight.id}-${example}-${eIdx}`}>
                        {eIdx > 0 && (
                          <span className="plip-phonics-example-sep" aria-hidden="true">
                            ·
                          </span>
                        )}
                        <button
                          type="button"
                          lang="en"
                          onClick={() => handlePlayExample(example)}
                          aria-pressed={playingExample}
                          aria-label={`${translate('发音')} ${example}`}
                          className={`plip-phonics-example-btn ${playingExample ? 'is-playing' : ''}`}
                        >
                          {example}
                        </button>
                      </Fragment>
                    );
                  })}
                </div>
              )}
            </div>
          ))}

          {hiddenInsightCount > 0 && (
            <button
              type="button"
              onClick={() => setExpandedInsights((prev) => !prev)}
              aria-expanded={expandedInsights}
              className="plip-phonics-more-btn"
            >
              <span>
                {expandedInsights
                  ? translate('收起')
                  : translate('展开其余 {count} 条规律', { count: hiddenInsightCount })}
              </span>
              <span className="plip-collapse-chev" aria-hidden="true">
                <ChevronDown className="size-3" />
              </span>
            </button>
          )}
        </div>
      )}

      {/* Minimal Legend (drawer variant only) */}
      {!isCompact && (
        <p className="plip-phonics-legend">
          {translate('灰线为静音字母 · 加粗为重读音节 · 点击「慢速拼读」慢速跟读')}
        </p>
      )}
    </div>
  );
}
