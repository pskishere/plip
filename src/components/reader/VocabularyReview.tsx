import { useEffect, useRef, useState, type FormEvent } from 'react';
import { translate } from '../../lib/i18n';
import { cardLanguage, maskVocabularyTerm, studyLanguages, vocabularyCardKey, vocabularyKey, type StudyLanguage, type VocabularyCard } from '../../lib/text/vocabulary';
import { Volume2 } from '../icons/IconfontIcons';

export const studyButton = 'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg bg-[var(--plip-surface-muted)] px-3 py-1.5 text-xs font-semibold text-[var(--plip-ink)] hover:bg-[var(--plip-surface-hover)] aria-pressed:bg-[var(--plip-accent-soft)] aria-pressed:text-[var(--plip-accent)] focus-visible:outline-2 focus-visible:outline-[var(--plip-accent)] cursor-pointer';
export const studyPrimaryButton = 'inline-flex min-h-9 items-center justify-center gap-1.5 rounded-lg bg-[var(--plip-accent)] px-3 py-1.5 text-xs font-semibold text-white hover:bg-[var(--plip-accent-hover)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--plip-accent)] cursor-pointer';

interface ReviewProps {
  cards: VocabularyCard[];
  onSpeak: (text: string, language: StudyLanguage) => void;
  onGrade: (card: VocabularyCard, remembered: boolean) => boolean;
  onJump: (chapterIndex: number, blockIndex: number) => void;
  onRemove: (card: VocabularyCard) => boolean;
}

export function VocabularyReview({ cards, onSpeak, onGrade, onJump, onRemove }: ReviewProps) {
  const [manual, setManual] = useState<string | null>(null);
  const saved = useRef<HTMLDetailsElement>(null);
  const review = useRef<HTMLDivElement>(null);
  const due = cards.filter(card => card.dueAt <= Date.now()).sort((a, b) => a.dueAt - b.dueAt);
  const current = cards.find(card => vocabularyCardKey(card) === manual) ?? due[0];

  if (!cards.length) {
    return <p className="py-8 text-sm leading-relaxed text-[var(--plip-ink-muted)]">{translate("选中单词或短语，查词后即可加入生词本。")}</p>;
  }

  return (
    <div className="space-y-5">
      <p role="status" className="text-xs text-[var(--plip-ink-muted)]">
        {due.length ? translate("{count} 个待复习", { count: due.length }) : translate("目前没有待复习的词卡。")}
      </p>
      <div ref={review} tabIndex={-1} hidden={!current}>
        {current && (
          <VocabularyRound
            key={vocabularyCardKey(current)}
            card={current}
            onSpeak={onSpeak}
            onGrade={(remembered) => { if (onGrade(current, remembered)) setManual(null); }}
            onJump={onJump}
          />
        )}
      </div>
      <details ref={saved} className="border-t border-[var(--plip-border)] pt-2">
        <summary className="cursor-pointer py-2 text-xs font-semibold text-[var(--plip-ink-muted)]">{translate("已保存的词句")}</summary>
        <ul className="divide-y divide-[var(--plip-border)]">
          {cards.map(card => {
            const key = vocabularyCardKey(card);
            const language = cardLanguage(card);
            return (
              <li key={key} className="flex flex-wrap items-center gap-x-2 gap-y-1 py-2">
                <span className="min-w-24 flex-1">
                  <span lang={language} dir="auto" className="block break-words text-sm font-medium">{card.term}</span>
                  <span lang={language} className="block text-[10px] text-[var(--plip-ink-muted)]">{studyLanguages[language]}</span>
                </span>
                <button
                  type="button"
                  className={studyButton}
                  aria-label={translate("复习 {term}", { term: card.term })}
                  onClick={() => {
                    setManual(key);
                    if (saved.current) saved.current.open = false;
                    requestAnimationFrame(() => review.current?.focus());
                  }}
                >
                  {translate("复习")}
                </button>
                <button
                  type="button"
                  className={studyButton}
                  aria-label={translate("移除 {term}", { term: card.term })}
                  onClick={() => { if (onRemove(card) && manual === key) setManual(null); }}
                >
                  {translate("移除")}
                </button>
              </li>
            );
          })}
        </ul>
      </details>
    </div>
  );
}

function VocabularyRound({ card, onGrade, onSpeak, onJump }: {
  card: VocabularyCard;
  onGrade: (remembered: boolean) => void;
  onSpeak: (text: string, language: StudyLanguage) => void;
  onJump: ReviewProps['onJump'];
}) {
  const [answer, setAnswer] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [correct, setCorrect] = useState<boolean | null>(null);
  const cloze = card.sentence && maskVocabularyTerm(card.sentence, card.term);
  const location = card.location;
  const language = cardLanguage(card);
  const result = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (revealed) result.current?.focus();
  }, [revealed]);

  function check(event: FormEvent) {
    event.preventDefault();
    if (!answer.trim()) return;
    setCorrect(vocabularyKey(answer, language) === vocabularyKey(card.term, language));
    setRevealed(true);
  }

  return (
    <section className="space-y-3 rounded-xl border border-[var(--plip-border)] p-3.5">
      {!revealed && (
        <>
          <h4 className="text-xs font-semibold text-[var(--plip-ink-soft)]">{translate(cloze ? "根据原句填空" : "回想这个词的意思")}</h4>
          <p lang={language} dir="auto" className="break-words text-base leading-relaxed">{cloze || card.term}</p>
          {cloze && card.meaning && <p className="text-xs leading-relaxed text-[var(--plip-ink-muted)]">{card.meaning}</p>}
          {cloze && (
            <form className="flex flex-wrap gap-2" onSubmit={check}>
              <input
                aria-label={translate("输入答案")}
                lang={language}
                dir="auto"
                value={answer}
                onChange={event => setAnswer(event.target.value)}
                autoCapitalize="none"
                autoComplete="off"
                spellCheck={false}
                className="h-9 min-w-0 flex-1 rounded-lg border border-[var(--plip-border)] bg-transparent px-2.5 text-sm outline-none focus-visible:border-[var(--plip-accent)]"
              />
              <button type="submit" disabled={!answer.trim()} className={studyPrimaryButton + ' disabled:opacity-45'}>
                {translate("检查答案")}
              </button>
            </form>
          )}
          <button type="button" className={studyButton} onClick={() => setRevealed(true)}>{translate("查看答案")}</button>
        </>
      )}
      {revealed && (
        <>
          {correct !== null && <p role="status" className="text-xs text-[var(--plip-ink-soft)]">{translate(correct ? "回答正确" : "答案如下")}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <h4 lang={language} dir="auto" ref={result} tabIndex={-1} className="break-words text-lg font-semibold">{card.term}</h4>
            <button type="button" className={studyButton} onClick={() => onSpeak(card.term, language)} aria-label={translate("播放发音")}>
              <Volume2 className="size-3.5" />
            </button>
          </div>
          {card.meaning && <p className="text-sm text-[var(--plip-ink-soft)]">{card.meaning}</p>}
          {card.sentence && <p lang={language} dir="auto" className="text-sm leading-relaxed">{card.sentence}</p>}
          <div className="flex flex-wrap gap-2">
            <button type="button" className={studyButton} onClick={() => onGrade(false)}>{translate("还要练")}</button>
            <button type="button" className={studyPrimaryButton} onClick={() => onGrade(true)}>{translate("记住了")}</button>
            {location && (
              <button type="button" className={studyButton} onClick={() => onJump(location.chapterIndex, location.blockIndex)}>
                {translate("回到原文")}
              </button>
            )}
          </div>
        </>
      )}
    </section>
  );
}
