import assert from 'node:assert/strict';
import test from 'node:test';
import { createWholeBookTranslationManager } from './wholeBookTranslationCore.ts';

function makeChapter(bookId, index, texts) {
  return {
    id: `${bookId}:${index}`,
    bookId,
    index,
    title: `Chapter ${index + 1}`,
    level: 0,
    charCount: texts.join('').length,
    blocks: texts.map(text => ({ type: 'paragraph', text })),
  };
}

test('continues whole-book translation while hidden and acquires/releases native background activity', async () => {
  const chapters = [
    makeChapter('book-1', 0, ['Hello world.', 'Second line.']),
    makeChapter('book-1', 1, ['Chapter two paragraph.']),
  ];
  const saved = new Map();
  let began = 0;
  let ended = 0;
  const chapterUpdates = [];

  const manager = createWholeBookTranslationManager({
    getBookChapter: async (_bookId, index) => chapters[index],
    getChapterTranslation: async (bookId, index, language) => saved.get(`${bookId}:${language}:${index}`),
    saveChapterTranslation: async (bookId, index, language, value) => {
      saved.set(`${bookId}:${language}:${index}`, value);
    },
    createChapterTranslator: async () => ({
      translate: async source => Object.fromEntries(source.map(part => [part.index, `ZH:${part.text}`])),
      dispose: () => {},
    }),
    beginBackgroundActivity: async () => {
      began += 1;
      return began;
    },
    endBackgroundActivity: async () => {
      ended += 1;
    },
    isOnline: () => true,
    isHidden: () => true,
    subscribeResumeSignals: () => () => {},
  });

  const unsubscribeUpdates = manager.subscribeChapterUpdates(update => chapterUpdates.push(update));
  // Simulate leaving the reader immediately after starting: unsubscribe state listener.
  const unsubscribeState = manager.subscribe(() => {});

  const started = manager.start({
    bookId: 'book-1',
    totalChapters: chapters.length,
    startChapterIndex: 0,
    language: 'zh-CN',
    engine: 'llm',
  });
  assert.equal(started, true);
  unsubscribeState();

  await manager.getWorkQueue();
  unsubscribeUpdates();

  const finalJob = manager.getJob('book-1', 'llm', 'zh-CN');
  assert.equal(finalJob?.phase, 'completed');
  assert.equal(finalJob?.completed, 2);
  assert.equal(finalJob?.total, 2);
  assert.equal(saved.get('book-1:zh-CN:0')?.paragraphs[0], 'ZH:Hello world.');
  assert.equal(saved.get('book-1:zh-CN:1')?.paragraphs[0], 'ZH:Chapter two paragraph.');
  assert.equal(chapterUpdates.length, 2);
  assert.equal(began, 1);
  assert.equal(ended, 1);
});

test('auto-resumes after transient background suspension without failing the job', async () => {
  const chapters = [
    makeChapter('book-2', 0, ['First sentence.']),
    makeChapter('book-2', 1, ['Second sentence.']),
  ];
  const saved = new Map();
  let hidden = true;
  let failedOnce = false;
  const resumeListeners = new Set();
  const waitingForResume = Promise.withResolvers();

  const manager = createWholeBookTranslationManager({
    getBookChapter: async (_bookId, index) => chapters[index],
    getChapterTranslation: async (bookId, index, language) => saved.get(`${bookId}:${language}:${index}`),
    saveChapterTranslation: async (bookId, index, language, value) => {
      saved.set(`${bookId}:${language}:${index}`, value);
    },
    createChapterTranslator: async () => ({
      translate: async source => {
        if (!failedOnce && source[0].text === 'Second sentence.') {
          failedOnce = true;
          throw new Error('Network connection was lost');
        }
        return Object.fromEntries(source.map(part => [part.index, `ZH:${part.text}`]));
      },
      dispose: () => {},
    }),
    beginBackgroundActivity: async () => 1,
    endBackgroundActivity: async () => {},
    isOnline: () => true,
    isHidden: () => hidden,
    subscribeResumeSignals: listener => {
      resumeListeners.add(listener);
      waitingForResume.resolve();
      return () => { resumeListeners.delete(listener); };
    },
  });

  manager.start({
    bookId: 'book-2',
    totalChapters: chapters.length,
    startChapterIndex: 0,
    language: 'zh-CN',
    engine: 'llm',
  });

  // Wait deterministically until the job subscribes for foreground resume on chapter 2.
  await waitingForResume.promise;
  const waitingJob = manager.getJob('book-2', 'llm', 'zh-CN');
  assert.equal(waitingJob?.phase, 'running');
  assert.equal(waitingJob?.waiting, 'background');
  assert.equal(waitingJob?.completed, 1);

  // Return to foreground and trigger resume signal.
  hidden = false;
  for (const listener of Array.from(resumeListeners)) listener();
  await manager.getWorkQueue();

  const finalJob = manager.getJob('book-2', 'llm', 'zh-CN');
  assert.equal(finalJob?.phase, 'completed');
  assert.equal(finalJob?.completed, 2);
  assert.equal(saved.get('book-2:zh-CN:1')?.paragraphs[0], 'ZH:Second sentence.');
});

test('supports explicit pause and cancels jobs when a book is deleted', async () => {
  const chapters = [makeChapter('book-3', 0, ['Wait here.'])];
  let releaseTranslate;
  const pendingTranslate = new Promise(resolve => { releaseTranslate = resolve; });

  const manager = createWholeBookTranslationManager({
    getBookChapter: async (_bookId, index) => chapters[index],
    getChapterTranslation: async () => undefined,
    saveChapterTranslation: async () => {},
    createChapterTranslator: async () => ({
      translate: async (_source) => {
        await pendingTranslate;
        return { 0: 'ZH:Wait here.' };
      },
      dispose: () => {},
    }),
    beginBackgroundActivity: async () => 1,
    endBackgroundActivity: async () => {},
    isOnline: () => true,
    isHidden: () => false,
    subscribeResumeSignals: () => () => {},
  });

  manager.start({
    bookId: 'book-3',
    totalChapters: 1,
    startChapterIndex: 0,
    language: 'zh-CN',
    engine: 'local',
  });

  manager.pause('book-3', 'local', 'zh-CN');
  assert.equal(manager.getJob('book-3', 'local', 'zh-CN')?.phase, 'paused');

  manager.cancelBook('book-3');
  assert.equal(manager.getJob('book-3', 'local', 'zh-CN'), undefined);
  releaseTranslate();
  await manager.getWorkQueue();
});

test('enriches language detection sample from cached chapters when starting on a short title chapter', async () => {
  const chapters = [
    makeChapter('book-4', 0, ['Part I']),
    makeChapter('book-4', 1, ['审讯者：现在开始对你的调查。希望你能够配合一下。叶文洁：我知道，有些事情你们也已经知道了。']),
  ];
  let receivedSample = '';

  const manager = createWholeBookTranslationManager({
    getBookChapter: async (_bookId, index) => chapters[index],
    getChapterTranslation: async () => undefined,
    saveChapterTranslation: async () => {},
    createChapterTranslator: async (_bookLanguage, sample) => {
      receivedSample = sample;
      return {
        translate: async source => Object.fromEntries(source.map(part => [part.index, `EN:${part.text}`])),
        dispose: () => {},
      };
    },
    beginBackgroundActivity: async () => 1,
    endBackgroundActivity: async () => {},
    isOnline: () => true,
    isHidden: () => false,
    subscribeResumeSignals: () => () => {},
  });

  manager.start({
    bookId: 'book-4',
    totalChapters: chapters.length,
    startChapterIndex: 0,
    knownChapters: chapters,
    bookLanguage: 'en',
    language: 'en',
    engine: 'hy_mt',
  });

  await manager.getWorkQueue();
  assert.match(receivedSample, /审讯者/);
  assert.equal(manager.getJob('book-4', 'hy_mt', 'en')?.phase, 'completed');
});
