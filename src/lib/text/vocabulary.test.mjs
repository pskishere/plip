import assert from 'node:assert/strict';
import test from 'node:test';
import { cardLanguage, gradeVocabularyCard, maskVocabularyTerm, studyTerm, suggestStudyLanguage, vocabularyCardKey, vocabularyKey } from './vocabulary.ts';

test('extracts words and phrases with their original accents and apostrophes', () => {
  assert.equal(studyTerm(' “don’t   give up!” '), 'don’t give up');
  assert.equal(vocabularyKey(' DON’T GIVE UP '), "don't give up");
  assert.equal(studyTerm('Bonjour à toutes et à tous!'), 'Bonjour à toutes et à tous');
  assert.equal(studyTerm('「申し込み」'), '申し込み');
  assert.equal(studyTerm('123'), null);
  assert.equal(studyTerm('word '.repeat(40)), null);
});

test('cloze hides each whole occurrence without altering adjacent words', () => {
  assert.equal(maskVocabularyTerm('Hope is different from hopelessness. Don’t lose hope!', 'hope'),
    '_____ is different from hopelessness. Don’t lose _____!');
  assert.equal(maskVocabularyTerm('I don’t think I will.', "don't think"), 'I _____ I will.');
  assert.equal(maskVocabularyTerm('Only this.', 'Only this'), undefined);
  assert.equal(maskVocabularyTerm('That was strange.', 'remarkable'), undefined);
  assert.equal(maskVocabularyTerm('昨日、図書館へ行きました。', '図書館'), '昨日、_____へ行きました。');
  assert.equal(maskVocabularyTerm('Nous sommes à la bibliothèque.', 'bibliothèque'), 'Nous sommes à la _____.');
});

test('review advances known cards and sends missed cards back to the short interval', () => {
  const start = 100_000;
  const card = { term: 'lantern', meaning: 'a portable light', dueAt: start, reviews: 0 };
  const day = 86_400_000;
  const first = gradeVocabularyCard(card, true, start);
  assert.equal(first.dueAt, start + day);
  assert.equal(first.reviews, 1);
  const second = gradeVocabularyCard(first, true, first.dueAt);
  assert.equal(second.dueAt, first.dueAt + 3 * day);
  const missed = gradeVocabularyCard(second, false, second.dueAt);
  assert.equal(missed.dueAt, second.dueAt + 600_000);
  assert.equal(missed.reviews, 0);
  assert.equal(missed.meaning, card.meaning);
});

test('keeps identical spellings in separate languages and reads older English cards', () => {
  const card = { term: 'Gift', meaning: 'poison', dueAt: 1, reviews: 0 };
  assert.equal(cardLanguage(card), 'en');
  assert.equal(vocabularyCardKey(card), 'en:gift');
  assert.equal(vocabularyCardKey({ ...card, language: 'de' }), 'de:gift');
  assert.equal(suggestStudyLanguage('図書館で本を借りました。'), 'ja');
  assert.equal(suggestStudyLanguage('도서관에서 책을 읽었습니다.'), 'ko');
  assert.equal(suggestStudyLanguage('La bibliothèque est ouverte.', 'fr-CA'), 'fr');
  assert.equal(suggestStudyLanguage('這是一段文字', 'zh-Hant-TW'), 'zh-TW');
});
