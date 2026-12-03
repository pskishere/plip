import { translate } from '../../lib/i18n';
import { formatCharCount } from '../../lib/utils';
import { Drawer } from '../common/Drawer';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { BookOpen, ExternalLink, Loader2, Sparkles, Volume2, X } from '../icons/IconfontIcons';
import type { ChapterData } from '../../types/book';
import {
  gradeVocabularyCard, isStudyLanguage, readStudyLanguage, readVocabulary, saveStudyLanguage, studyLanguages,
  studyTerm, updateVocabulary, vocabularyCardKey, vocabularyKey, type StudyLanguage, type VocabularyCard, type VocabularySource,
} from '../../lib/text/vocabulary';
import { useMotionClosing } from '../common/MotionPresence';
import { VocabularyReview, studyButton, studyPrimaryButton } from './VocabularyReview';

interface WordLookupDrawerProps {
  word: string | null;
  bookId: string;
  source?: VocabularySource;
  privateBook: boolean;
  onPauseListening?: () => void;
  onToast: (text: string) => void;
  allChapters: ChapterData[];
  onJump: (chapterIndex: number, blockIndex: number) => void;
  onAskAi: (word: string, language?: StudyLanguage) => void;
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

export function WordLookupDrawer({
  word,
  bookId,
  source,
  privateBook,
  onPauseListening,
  onToast,
  allChapters,
  onJump,
  onAskAi,
  onClose,
}: WordLookupDrawerProps) {
  const cleanWord = word?.trim() ?? '';
  const term = source ? studyTerm(cleanWord) : null;
  const sentence = source?.sentence;
  const [language, setLanguage] = useState<StudyLanguage>(() => (
    (!privateBook && readStudyLanguage(bookId)) || source?.language || 'en'
  ));
  const dictionaryWord = term && language === 'en' ? vocabularyKey(term, language) : '';
  const isEnglish = /^[a-z]+(?:[-'][a-z]+)*$/.test(dictionaryWord);
  const [review, setReview] = useState(word === null);
  const [cards, setCards] = useState(() => privateBook ? [] : readVocabulary(bookId));
  const [meaningDraft, setMeaningDraft] = useState<string>();
  const meaningId = useId();
  const languageId = useId();
  const [speechRate, setSpeechRate] = useState<1 | 0.75>(1);
  const speech = useRef<PronunciationPlayer>({});
  const closing = useMotionClosing();
  const [loading, setLoading] = useState(isEnglish);
  const [dictData, setDictData] = useState<DictEntry | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isEnglish) {
      setDictData(null);
      setError(null);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError(null);
    fetch(`https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(dictionaryWord)}`, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(translate("未查询到该英文词条"));
        return res.json();
      })
      .then((rows) => {
        if (!active || !Array.isArray(rows) || rows.length === 0) return;
        const first = rows[0];
        const audio = first.phonetics?.find((p: { audio?: string }) => /^https:\/\//.test(p.audio ?? ''))?.audio;
        setDictData({
          phonetic:
            first.phonetic || first.phonetics?.find((p: { text?: string }) => p.text)?.text,
          audioUrl: audio,
          meanings: (first.meanings ?? []).slice(0, 3),
        });
      })
      .catch((err) => {
        if (active) setError((err as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [dictionaryWord, isEnglish]);

  useEffect(() => () => stopSpeech(speech.current), [closing, review]);

  function speak(text: string, speechLanguage: StudyLanguage, recordedWord = false) {
    onPauseListening?.();
    const player = speech.current;
    stopSpeech(player);
    const say = () => {
      if (!window.speechSynthesis || !window.SpeechSynthesisUtterance) {
        onToast(translate("当前设备没有该语言的发音。"));
        return;
      }
      const requested = speechLanguage.toLowerCase();
      const base = requested.split('-')[0];
      const voices = window.speechSynthesis.getVoices().filter(candidate => candidate.localService);
      const voice = voices.find(candidate => candidate.lang.toLowerCase().replaceAll('_', '-') === requested)
        ?? voices.find(candidate => candidate.lang.toLowerCase().split(/[-_]/)[0] === base);
      if (privateBook && !voice) {
        onToast(translate("当前设备没有该语言的发音。"));
        return;
      }
      const utterance = new SpeechSynthesisUtterance(text);
      utterance.lang = voice?.lang ?? (speechLanguage === 'en' ? 'en-US' : speechLanguage);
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
    if (speechLanguage === 'en' && recordedWord && dictData?.audioUrl) {
      const audio = new Audio(dictData.audioUrl);
      audio.playbackRate = speechRate;
      player.audio = audio;
      void audio.play().catch(() => { if (player.audio === audio) say(); });
    } else {
      say();
    }
  }

  function changeCards(update: (items: VocabularyCard[]) => VocabularyCard[]) {
    if (privateBook) return false;
    try {
      setCards(updateVocabulary(bookId, update));
      return true;
    } catch {
      onToast(translate("生词本保存失败，请重试。"));
      return false;
    }
  }

  const key = term ? vocabularyCardKey({ term, language }) : '';
  const savedCard = key ? cards.find(card => vocabularyCardKey(card) === key) : undefined;
  const meaning = meaningDraft ?? (savedCard?.meaning || (isEnglish ? dictData?.meanings[0]?.definitions?.[0]?.definition : '') || '');

  function chooseLanguage(value: string) {
    if (!isStudyLanguage(value)) return;
    stopSpeech(speech.current);
    setLanguage(value);
    setMeaningDraft(undefined);
    if (!privateBook) saveStudyLanguage(bookId, value);
  }

  function saveCard() {
    if (!term) return;
    const now = Date.now();
    if (changeCards(items => {
      const previous = items.find(card => vocabularyCardKey(card) === key);
      const next = { ...previous, ...source, term, language, meaning: meaning.trim(), dueAt: previous?.dueAt ?? now, reviews: previous?.reviews ?? 0 };
      return previous ? items.map(card => card === previous ? next : card) : [next, ...items];
    })) onToast(translate(savedCard ? "已更新词卡" : "已加入生词本"));
  }

  const occurrences = useMemo(() => {
    if (!cleanWord) return [];
    const q = cleanWord.toLowerCase();
    const hits: Array<{ chapterIndex: number; chapterTitle: string; blockIndex: number; snippet: string }> = [];
    for (const ch of allChapters) {
      for (let i = 0; i < ch.blocks.length; i++) {
        const b = ch.blocks[i];
        if (!('text' in b)) continue;
        const idx = b.text.toLowerCase().indexOf(q);
        if (idx !== -1) {
          const s = Math.max(0, idx - 22);
          const e = Math.min(b.text.length, idx + cleanWord.length + 42);
          hits.push({
            chapterIndex: ch.index,
            chapterTitle: ch.title,
            blockIndex: i,
            snippet: (s > 0 ? '…' : '') + b.text.slice(s, e) + (e < b.text.length ? '…' : ''),
          });
          if (hits.length >= 8) return hits;
        }
      }
    }
    return hits;
  }, [allChapters, cleanWord]);

  const openReview = review && !privateBook;

  return (
    <Drawer label={translate(openReview ? "生词本" : "全书查词")} width="sm:max-w-md" obscureBackground={openReview} onClose={onClose}>
      <div className="flex items-center justify-between gap-2 px-4 sm:px-5 pt-3 pb-2.5">
        <div className="flex items-center gap-2 min-w-0">
          <BookOpen className="h-4 w-4 text-[var(--plip-accent)] shrink-0" />
          <h3 lang={!openReview && term ? language : undefined} dir="auto" className="min-w-0 break-words text-[15px] font-bold tracking-tight">
            {openReview ? translate("生词本") : cleanWord}
          </h3>
          {!openReview && isEnglish && dictData?.phonetic && (
            <span className="text-xs text-[var(--plip-ink-muted)] font-mono shrink-0">{dictData.phonetic}</span>
          )}
        </div>
        <button
          onClick={onClose}
          aria-label={translate(openReview ? "关闭" : "关闭查词")}
          className="flex h-6.5 w-6.5 shrink-0 items-center justify-center rounded-full text-[var(--plip-ink-muted)] hover:bg-[var(--plip-surface-hover)] hover:text-[var(--plip-ink)] transition cursor-pointer plip-close-button"
        >
          <X className="size-3.5" />
        </button>
      </div>

      {!privateBook && term && (
        <div className="flex gap-2 border-b border-[var(--plip-border)] px-4 pb-2 sm:px-5">
          <button type="button" className={studyButton} aria-pressed={!review} onClick={() => setReview(false)}>{translate("查词")}</button>
          <button type="button" className={studyButton} aria-pressed={review} onClick={() => setReview(true)}>{translate("生词本")}</button>
        </div>
      )}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 sm:px-5 py-3 space-y-3.5 text-xs">
        {openReview ? (
          <VocabularyReview
            cards={cards}
            onSpeak={speak}
            onJump={(chapterIndex, blockIndex) => { onJump(chapterIndex, blockIndex); onClose(); }}
            onGrade={(card, remembered) => changeCards(items => items.map(item =>
              vocabularyCardKey(item) === vocabularyCardKey(card) ? gradeVocabularyCard(item, remembered) : item
            ))}
            onRemove={card => changeCards(items => items.filter(item => vocabularyCardKey(item) !== vocabularyCardKey(card)))}
          />
        ) : (
          <>
            {term && (
              <section className="space-y-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor={languageId} className="font-semibold text-[var(--plip-ink-muted)]">{translate("学习语言")}</label>
                  <select
                    id={languageId}
                    value={language}
                    onChange={event => chooseLanguage(event.target.value)}
                    className="min-h-9 rounded-lg border border-[var(--plip-border)] bg-[var(--plip-surface)] px-2 text-sm"
                  >
                    {Object.entries(studyLanguages).map(([value, name]) => <option key={value} value={value} lang={value}>{name}</option>)}
                  </select>
                </div>
                <div className="flex flex-wrap gap-2">
                  <button type="button" onClick={() => speak(term, language, true)} className={studyButton}>
                    <Volume2 className="size-3.5" />{translate("播放发音")}
                  </button>
                  {sentence && sentence !== term && (
                    <button type="button" onClick={() => speak(sentence, language)} className={studyButton}>
                      <Volume2 className="size-3.5" />{translate("朗读原句")}
                    </button>
                  )}
                  <button type="button" aria-pressed={speechRate === 0.75} className={studyButton} onClick={() => setSpeechRate(rate => rate === 1 ? 0.75 : 1)}>
                    {translate("慢速")}
                  </button>
                </div>
                {sentence && sentence !== term && (
                  <div className="rounded-lg bg-[var(--plip-surface-muted)] p-3">
                    <h4 className="mb-1 font-semibold text-[var(--plip-ink-muted)]">{translate("原句")}</h4>
                    <p lang={language} dir="auto" className="break-words text-sm leading-relaxed">{sentence}</p>
                  </div>
                )}
                {!privateBook && (
                  <div className="space-y-1.5">
                    <label htmlFor={meaningId} className="font-semibold text-[var(--plip-ink-muted)]">{translate("释义或记忆提示")}</label>
                    <div className="flex flex-wrap gap-2">
                      <input
                        id={meaningId}
                        value={meaning}
                        maxLength={300}
                        onChange={event => setMeaningDraft(event.target.value)}
                        className="min-h-9 min-w-28 flex-1 rounded-lg border border-[var(--plip-border)] bg-transparent px-2 text-sm outline-none focus-visible:border-[var(--plip-accent)]"
                      />
                      <button type="button" className={studyPrimaryButton} onClick={saveCard}>
                        {translate(savedCard ? "更新词卡" : "加入生词本")}
                      </button>
                    </div>
                  </div>
                )}
              </section>
            )}
            {/* The online dictionary accepts individual English words. */}
            {isEnglish ? (
              loading ? (
                <div className="flex items-center justify-center gap-2 py-6 text-[var(--plip-ink-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  <span>{translate("正在查询释义…")}</span>
                </div>
              ) : dictData ? (
                <div className="space-y-2.5">
                  {dictData.meanings.map((m, i) => (
                    <div key={i} className="rounded-xl bg-[var(--plip-surface-muted)]/70 p-3 space-y-1.5">
                      <span className="inline-block rounded-md bg-[var(--plip-accent-soft)] px-2 py-0.5 text-[10px] font-semibold text-[var(--plip-accent)]">
                        {m.partOfSpeech}
                      </span>
                      {m.definitions.slice(0, 2).map((d, j) => (
                        <div key={j} className="space-y-0.5">
                          <p className="leading-relaxed text-[var(--plip-ink)]">
                            {j + 1}. {d.definition}
                          </p>
                          {d.example && (
                            <p className="italic text-[11px] text-[var(--plip-ink-muted)]">
                              “{d.example}”
                            </p>
                          )}
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              ) : (
                <div className="rounded-xl bg-[var(--plip-surface-muted)]/70 p-3 text-[var(--plip-ink-muted)]">
                  {error || translate("暂无离线英文词条，可使用下方「AI 深度释义」结合语境解析。")}
                </div>
              )
            ) : !term || language.startsWith('zh') ? (
              <div className="flex items-center justify-between rounded-xl bg-[var(--plip-surface-muted)]/70 px-3.5 py-2.5 text-[11.5px] text-[var(--plip-ink-soft)]">
                <span>{translate("全书出现 {count} 处", { count: occurrences.length })}</span>
                <span className="text-[var(--plip-ink-muted)]">{formatCharCount(cleanWord.length)}</span>
              </div>
            ) : null}

            {/* In-book occurrences */}
            {occurrences.length > 0 && (
              <div className="space-y-1.5">
                <div className="px-0.5 text-[11px] font-semibold text-[var(--plip-ink-muted)]">
                  {translate("全书上下文")}
                </div>
                <div className="divide-y divide-[var(--plip-border)] overflow-hidden rounded-xl bg-[var(--plip-surface)]">
                  {occurrences.map((occ, idx) => (
                    <button
                      key={idx}
                      onClick={() => {
                        onJump(occ.chapterIndex, occ.blockIndex);
                        onClose();
                      }}
                      className="flex w-full items-start justify-between gap-2 px-3 py-2.5 text-left hover:bg-[var(--plip-surface-hover)] transition cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] font-semibold text-[var(--plip-accent)] truncate">
                          {occ.chapterTitle}
                        </div>
                        <p className="mt-0.5 line-clamp-2 text-[11px] leading-relaxed text-[var(--plip-ink-soft)]">
                          {occ.snippet}
                        </p>
                      </div>
                      <ExternalLink className="mt-0.5 h-3 w-3 shrink-0 text-[var(--plip-ink-muted)]" />
                    </button>
                  ))}
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {!openReview && <div className="px-4 sm:px-5 pb-4 pt-2.5">
        <button
          onClick={() => {
            onClose();
            onAskAi(cleanWord, term ? language : undefined);
          }}
          className="flex h-9.5 w-full items-center justify-center gap-1.5 rounded-xl bg-[var(--plip-accent)] text-xs font-semibold text-white hover:bg-[var(--plip-accent-hover)] active:scale-[0.99] transition cursor-pointer"
        >
          <Sparkles className="h-3.5 w-3.5" />
          <span>{translate("AI 深度释义")}</span>
        </button>
      </div>}
    </Drawer>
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
