import { useEffect, useMemo, useRef, useState } from 'react';
import {
  createChapterTranslator, TranslationConfigError, TranslationLanguageError, TranslationLocalMtNotReadyError,
  translationLanguages, type TranslationEngine, type TranslationLanguage,
} from '../../lib/ai/bookTranslation';
import { translate, useLocale } from '../../lib/i18n';
import {
  resolvePluginDisplayName,
  type DictionaryLookupResult,
} from '../../core/plugins/sourceProtocol';
import { isTauriApp } from '../../lib/native/tauriBridge';
import type { ReaderSearchHit, SelectionSnapshot } from '../../lib/reader/selectionSnapshot';
import type { StudyLanguage } from '../../lib/text/selectionLanguage';
import type { AiSettings } from '../../types/book';
import { useMotionClosing } from '../common/MotionPresence';
import { SelectMenu } from '../common/SelectMenu';
import { BookOpen, ChevronDown, ExternalLink, Loader2, Sparkles, Type, Volume2 } from '../icons/IconfontIcons';
import { ReaderControlDrawer, READER_CONTROL_BODY, READER_CONTROL_SECTION, READER_CONTROL_TITLE } from './ReaderControlDrawer';

const languageOptions = (Object.keys(translationLanguages) as TranslationLanguage[]).map(value => ({
  value, label: translationLanguages[value], lang: value,
}));
const lookupButton = 'plip-press-control inline-flex min-h-6.5 items-center justify-center gap-1 rounded-md px-2 py-1 text-[11px] leading-4 font-medium enabled:cursor-pointer disabled:opacity-50 pointer-coarse:min-h-7.5';
const actionButton = `${lookupButton} bg-[var(--plip-surface-muted)] text-[var(--plip-ink-soft)] enabled:hover:bg-[var(--plip-surface-hover)] aria-pressed:bg-[var(--plip-accent-soft)] aria-pressed:text-[var(--plip-accent)]`;
const accentButton = `${lookupButton} bg-[var(--plip-accent-soft)] text-[var(--plip-accent)] enabled:hover:bg-[var(--plip-accent-soft)]/75`;

interface WordLookupDrawerProps {
  selection: Readonly<SelectionSnapshot>;
  sourceLanguage: StudyLanguage;
  defaultTargetLanguage: TranslationLanguage;
  translationReady: boolean;
  engine: TranslationEngine;
  aiSettings?: AiSettings;
  onPauseListening?: () => void;
  onToast: (text: string) => void;
  searchOccurrences: (query: string, limit: number) => ReadonlyArray<ReaderSearchHit>;
  onJump: (chapterIndex: number, blockIndex: number) => void;
  onSaveNote?: (text: string) => Promise<void>;
  onAskAi?: () => void;
  onTraceInBook?: () => void;
  onClose: () => void;
}

interface DictMeaning {
  partOfSpeech: string;
  definitions: Array<{ definition: string; example?: string }>;
}

interface DictEntry {
  phonetic?: string;
  audioUrl?: string;
  meanings: DictMeaning[];
}

interface PluginDictCard {
  pluginId: string;
  pluginName: string;
  entry: DictionaryLookupResult;
}

type SelectionTranslation = { target: TranslationLanguage } & (
  { text: string; error?: never } | { error: string; text?: never }
);

function translationError(error: unknown) {
  if (error instanceof TranslationLanguageError) {
    return translate(error.reason === 'same'
      ? "所选文字已经是目标语言，请切换目标语言。"
      : "无法识别所选文字的语言。");
  }
  if (error instanceof TranslationConfigError) {
    return translate("尚未配置对话大模型。请先在「设置 → 对话模型」中连接账号或填写 API，或切换为本地离线翻译。");
  }
  if (error instanceof TranslationLocalMtNotReadyError) {
    return translate("离线高精度翻译还没下载，请先下载（约 1.35 GB）或换一种翻译方式。");
  }
  if (error instanceof Error && 'code' in error) {
    if (error.code === 'unsupported') return translate("本机翻译暂不支持这个语言组合。");
    if (error.code === 'download') return translate("离线翻译下载失败。请检查网络后重试。");
  }
  return translate("翻译失败，请重试。");
}

export function WordLookupDrawer({
  selection,
  sourceLanguage,
  defaultTargetLanguage,
  translationReady,
  engine,
  aiSettings,
  onPauseListening,
  onToast,
  searchOccurrences,
  onJump,
  onSaveNote,
  onAskAi,
  onTraceInBook,
  onClose,
}: WordLookupDrawerProps) {
  const { text, isPrivate: privateBook } = selection;
  const [targetOverride, setTargetOverride] = useState<TranslationLanguage>();
  const targetLanguage = targetOverride ?? defaultTargetLanguage;
  const [result, setResult] = useState<SelectionTranslation>();
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const [savedTranslation, setSavedTranslation] = useState<SelectionTranslation>();
  const [speechRate, setSpeechRate] = useState<1 | 0.75>(1);
  const speech = useRef<PronunciationPlayer>({});
  const closing = useMotionClosing();
  const locale = useLocale();
  const [dictData, setDictData] = useState<DictEntry | null>(null);
  const [pluginDictCards, setPluginDictCards] = useState<PluginDictCard[]>([]);
  const currentTranslation = result?.target === targetLanguage ? result : undefined;

  useEffect(() => {
    if (!translationReady || closing) return;
    const controller = new AbortController();
    const { signal } = controller;
    setResult(undefined);

    async function run() {
      try {
        const translator = await createChapterTranslator(sourceLanguage, text, targetLanguage, signal, {
          engine: privateBook && engine === 'llm' ? 'local' : engine,
          aiSettings,
        });
        try {
          const translated = (await translator.translate([{ index: 0, text }]))[0];
          signal.throwIfAborted();
          if (!translated) throw new Error('Empty selection translation');
          setResult({ target: targetLanguage, text: translated });
        } finally {
          translator.dispose();
        }
      } catch (error) {
        if (!signal.aborted) setResult({ target: targetLanguage, error: translationError(error) });
      }
    }

    void run();
    return () => controller.abort();
  }, [aiSettings, closing, engine, privateBook, retry, sourceLanguage, targetLanguage, text, translationReady]);

  useEffect(() => {
    if (closing || privateBook || sourceLanguage !== 'en') return;
    const word = text.replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, '').replace(/[‘’]/gu, "'").toLowerCase();
    if (!/^[a-z]+(?:[-'][a-z]+)*$/.test(word)) return;
    const controller = new AbortController();
    const { signal } = controller;
    fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(word)}`, { signal })
      .then(res => res.ok ? res.json() : null)
      .then(rows => {
        if (signal.aborted || !Array.isArray(rows) || !rows[0]) return;
        const first = rows[0];
        setDictData({
          phonetic: first.phonetic || first.phonetics?.find((p: { text?: string }) => p.text)?.text,
          audioUrl: first.phonetics?.find((p: { audio?: string }) => /^https:\/\//.test(p.audio ?? ''))?.audio,
          meanings: (first.meanings ?? []).slice(0, 3),
        });
      })
      .catch(() => {});
    return () => controller.abort();
  }, [closing, privateBook, sourceLanguage, text]);

  useEffect(() => {
    if (import.meta.env.MODE === 'app-store' || closing || privateBook || !isTauriApp()) {
      setPluginDictCards([]);
      return;
    }
    const term = text.trim();
    if (!term || term.length > 160) {
      setPluginDictCards([]);
      return;
    }
    let alive = true;
    setPluginDictCards([]);
    void import('../../lib/native/pluginHost')
      .then(async ({ getNativePluginRuntime }) => {
        const runtime = getNativePluginRuntime();
        let providers = runtime.getByCapability('dictionary-lookup');
        if (providers.length === 0 && runtime.getInstalled().length === 0) {
          await runtime.refresh().catch(() => {});
          providers = runtime.getByCapability('dictionary-lookup');
        }
        if (!alive || providers.length === 0) return;
        const settled = await Promise.allSettled(
          providers.map(async (record): Promise<PluginDictCard | null> => {
            const entry = await runtime.lookupDictionary(record.manifest.id, {
              term,
              sourceLanguage,
              targetLanguage,
            });
            if (!entry) return null;
            return {
              pluginId: record.manifest.id,
              pluginName: resolvePluginDisplayName(record.manifest, locale),
              entry,
            };
          }),
        );
        if (!alive) return;
        const next: PluginDictCard[] = [];
        for (const outcome of settled) {
          if (outcome.status === 'fulfilled' && outcome.value) {
            next.push(outcome.value);
          }
        }
        setPluginDictCards(next);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [closing, locale, privateBook, sourceLanguage, targetLanguage, text]);

  useEffect(() => () => stopSpeech(speech.current), [closing]);

  function speak() {
    onPauseListening?.();
    const player = speech.current;
    stopSpeech(player);
    const say = () => {
      if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
        onToast(translate("当前设备没有该语言的发音。"));
        return;
      }
      const requested = sourceLanguage.toLowerCase();
      const base = requested.split('-')[0];
      const voices = window.speechSynthesis.getVoices().filter(candidate => candidate.localService);
      const voice = voices.find(candidate => candidate.lang.toLowerCase().replaceAll('_', '-') === requested)
        ?? voices.find(candidate => candidate.lang.toLowerCase().split(/[-_]/)[0] === base);
      if (privateBook && !voice) {
        onToast(translate("当前设备没有该语言的发音。"));
        return;
      }
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = voice?.lang ?? (sourceLanguage === 'en' ? 'en-US' : sourceLanguage);
      if (voice) utterance.voice = voice;
      utterance.rate = speechRate;
      utterance.onend = () => { if (player.utterance === utterance) player.utterance = undefined; };
      utterance.onerror = () => {
        if (player.utterance !== utterance) return;
        player.utterance = undefined;
        onToast(translate("当前设备没有该语言的发音。"));
      };
      player.utterance = utterance;
      window.speechSynthesis.speak(utterance);
    };
    if (dictData?.audioUrl) {
      const audio = new Audio(dictData.audioUrl);
      audio.playbackRate = speechRate;
      player.audio = audio;
      void audio.play().catch(() => { if (player.audio === audio) say(); });
    } else {
      say();
    }
  }

  async function saveNote() {
    if (!currentTranslation?.text || !onSaveNote || saving) return;
    setSaving(true);
    try {
      await onSaveNote(currentTranslation.text);
      setSavedTranslation(currentTranslation);
      onToast(translate("已存为读书笔记"));
    } catch {
      onToast(translate("笔记保存失败，请重试。"));
    } finally {
      setSaving(false);
    }
  }

  const occurrences = useMemo(() => searchOccurrences(text, 8), [searchOccurrences, text]);

  return (
    <ReaderControlDrawer title={translate("全书查词")} onClose={onClose}>
      <div className={`${READER_CONTROL_BODY} text-xs`}>
        <section className={READER_CONTROL_SECTION}>
          <h3 lang={sourceLanguage} dir="auto" className="whitespace-pre-wrap text-base font-semibold [overflow-wrap:anywhere]">{text}</h3>
          {dictData?.phonetic && <p className="font-mono text-xs text-[var(--plip-ink-muted)]">{dictData.phonetic}</p>}
          <div className="flex flex-wrap gap-1.5">
            <button type="button" onClick={speak} className={actionButton}>
              <Volume2 className="size-3 shrink-0" aria-hidden="true" />{translate("朗读选中文字")}
            </button>
            <button type="button" aria-pressed={speechRate === 0.75} className={actionButton} onClick={() => setSpeechRate(rate => rate === 1 ? 0.75 : 1)}>
              {translate("慢速")}
            </button>
          </div>
        </section>

        <section className={READER_CONTROL_SECTION} aria-label={translate("译文")}>
          <div className="flex items-center justify-between gap-2">
            <h3 className={READER_CONTROL_TITLE}>
              <Type className="size-3.5 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
              {translate("目标语言")}
            </h3>
            <SelectMenu
              label={translate("目标语言")}
              value={targetLanguage}
              options={languageOptions}
              onChange={value => {
                setResult(undefined);
                setTargetOverride(value);
              }}
              className="min-h-6.5 pointer-coarse:min-h-7.5"
            />
          </div>
          {currentTranslation?.text ? (
            <p role="status" lang={targetLanguage} dir="auto" className="whitespace-pre-wrap text-sm leading-relaxed [overflow-wrap:anywhere]">
              {currentTranslation.text}
            </p>
          ) : currentTranslation?.error ? (
            <div className="space-y-2">
              <p role="alert" className="leading-relaxed text-[var(--plip-ink-soft)]">{currentTranslation.error}</p>
              <button type="button" onClick={() => setRetry(current => current + 1)} className={actionButton}>{translate("重试")}</button>
            </div>
          ) : (
            <p role="status" className="flex items-center gap-1.5 text-[var(--plip-ink-soft)]">
              <Loader2 className="size-3.5 motion-safe:animate-spin" aria-hidden="true" />
              {translate("正在翻译选中文字…")}
            </p>
          )}
          {(onAskAi || onTraceInBook || (currentTranslation?.text && onSaveNote)) && (
            <div className="flex flex-wrap gap-1.5">
              {currentTranslation?.text && onSaveNote && (
                <button type="button" onClick={() => void saveNote()} disabled={saving || savedTranslation === currentTranslation} className={actionButton}>
                  {translate(savedTranslation === currentTranslation ? "已存为读书笔记" : saving ? "保存中…" : "存为笔记")}
                </button>
              )}
              {onAskAi && (
                <button type="button" onClick={() => { onClose(); onAskAi(); }} className={accentButton}>
                  <Sparkles className="size-3" aria-hidden="true" />
                  {translate("AI 深度释义")}
                </button>
              )}
              {onTraceInBook && (
                <button type="button" onClick={() => { onClose(); onTraceInBook(); }} className={actionButton}>
                  <BookOpen className="size-3" aria-hidden="true" />
                  {translate("本书脉络")}
                </button>
              )}
            </div>
          )}
        </section>

        {!!dictData?.meanings.length && (
          <section className={READER_CONTROL_SECTION} lang="en">
            {dictData.meanings.map((meaning, index) => (
              <div key={index} className="space-y-1.5">
                <span className="inline-block rounded-md bg-[var(--plip-accent-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--plip-accent)]">
                  {meaning.partOfSpeech}
                </span>
                {meaning.definitions.slice(0, 2).map((definition, definitionIndex) => (
                  <div key={definitionIndex} className="space-y-0.5">
                    <p className="leading-relaxed">{definition.definition}</p>
                    {definition.example && <p className="italic text-[var(--plip-ink-soft)]">{definition.example}</p>}
                  </div>
                ))}
              </div>
            ))}
          </section>
        )}

        {pluginDictCards.map(({ pluginId, pluginName, entry }) => (
          <section key={pluginId} className={READER_CONTROL_SECTION} aria-label={pluginName}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className={READER_CONTROL_TITLE}>
                <BookOpen className="size-3.5 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />
                <span className="truncate">{pluginName}</span>
              </h3>
              <div className="flex items-center gap-1.5">
                {entry.phonetic && (
                  <span className="font-mono text-[11px] text-[var(--plip-ink-muted)]">{entry.phonetic}</span>
                )}
                {entry.audioUrl && (
                  <button
                    type="button"
                    aria-label={translate('朗读选中文字')}
                    onClick={() => {
                      onPauseListening?.();
                      stopSpeech(speech.current);
                      const audio = new Audio(entry.audioUrl);
                      audio.playbackRate = speechRate;
                      speech.current.audio = audio;
                      void audio.play().catch(() => {});
                    }}
                    className={actionButton}
                  >
                    <Volume2 className="size-3 shrink-0" aria-hidden="true" />
                  </button>
                )}
              </div>
            </div>
            {entry.meanings.map((meaning, mIdx) => (
              <div key={mIdx} className="space-y-1.5">
                {meaning.partOfSpeech && (
                  <span className="inline-block rounded-md bg-[var(--plip-accent-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--plip-accent)]">
                    {meaning.partOfSpeech}
                  </span>
                )}
                {meaning.definitions.slice(0, 3).map((def, dIdx) => (
                  <div key={dIdx} className="space-y-0.5">
                    <p className="leading-relaxed [overflow-wrap:anywhere]">{def.definition}</p>
                    {def.example && (
                      <p className="italic text-[var(--plip-ink-soft)] [overflow-wrap:anywhere]">{def.example}</p>
                    )}
                  </div>
                ))}
              </div>
            ))}
            {(entry.attribution || entry.sourceUrl) && (
              <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-[10.5px] text-[var(--plip-ink-muted)]">
                {entry.attribution && <span className="truncate">{entry.attribution}</span>}
                {entry.sourceUrl && (
                  <a
                    href={entry.sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-[var(--plip-accent)] hover:underline"
                  >
                    <span>{translate('来源')}</span>
                    <ExternalLink className="size-2.5" aria-hidden="true" />
                  </a>
                )}
              </div>
            )}
          </section>
        ))}

        {occurrences.length > 0 && (
          <details className={`group ${READER_CONTROL_SECTION}`}>
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
              <span className={READER_CONTROL_TITLE}>
                <BookOpen className="size-3.5 shrink-0 text-[var(--plip-accent)]" aria-hidden="true" />{translate("全书上下文")}
              </span>
              <ChevronDown className="size-3.5 shrink-0 text-[var(--plip-ink-soft)] group-open:rotate-180" aria-hidden="true" />
            </summary>
            <div className="space-y-1.5">
              {occurrences.map(occurrence => (
                <button
                  key={`${occurrence.chapterIndex}:${occurrence.blockIndex}:${occurrence.textOffset}`}
                  type="button"
                  onClick={() => {
                    onJump(occurrence.chapterIndex, occurrence.blockIndex);
                    onClose();
                  }}
                  className="flex w-full items-start justify-between gap-2 rounded-lg bg-[var(--plip-surface-muted)] px-2.5 py-2 text-start hover:bg-[var(--plip-surface-hover)] cursor-pointer"
                >
                  <div className="min-w-0">
                    <div className="truncate font-semibold text-[var(--plip-accent)]">{occurrence.chapterTitle}</div>
                    <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                      {occurrence.before}{occurrence.match}{occurrence.after}
                    </p>
                  </div>
                  <ExternalLink className="mt-0.5 size-3 shrink-0 text-[var(--plip-ink-muted)]" aria-hidden="true" />
                </button>
              ))}
            </div>
          </details>
        )}
      </div>
    </ReaderControlDrawer>
  );
}

interface PronunciationPlayer {
  audio?: HTMLAudioElement;
  utterance?: SpeechSynthesisUtterance;
}

function stopSpeech(player: PronunciationPlayer) {
  player.audio?.pause();
  player.audio = undefined;
  if (player.utterance) {
    player.utterance = undefined;
    window.speechSynthesis?.cancel();
  }
}
