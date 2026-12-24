import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AGENT_APP_ERRORS,
  dropboxStatusForAgent,
  planClearCloudAudiobookPack,
  planEnqueueDesktopWork,
  selectVisibleDesktopJobs,
} from './agentAppOperations.ts';

const prose = { id: 'book-a', title: 'Readable', format: 'epub', totalChapters: 12 };
const comic = { id: 'book-c', title: 'Pictures', format: 'cbz', totalChapters: 4 };
const archiveComic = { id: 'book-d', title: 'Archive', format: 'epub', localComicArchive: true, totalChapters: 3 };
const news = { id: 'news:today', title: 'Headline', format: 'epub', totalChapters: 1 };
const savedEdge = {
  engine: 'edge',
  edgeVoice: 'zh-CN-XiaoxiaoNeural',
  localVoice: 'gentle-female',
  localEnglishVoice: 'british-male',
};
const savedLocal = { ...savedEdge, engine: 'local_zipvoice' };

function job(partial) {
  return {
    id: partial.id,
    kind: partial.kind,
    bookId: partial.bookId,
    bookTitle: partial.bookTitle ?? partial.bookId,
    status: partial.status ?? 'pending',
    createdAt: partial.createdAt ?? 1,
    updatedAt: partial.updatedAt ?? 1,
    ...partial,
  };
}

test('desktop job list keeps visible work and drops private books, news, and image translations', () => {
  const visible = new Set(['book-a', 'book-c']);
  const books = [prose, comic];
  const listed = selectVisibleDesktopJobs([
    job({ id: 'run', kind: 'book_translation', bookId: 'book-a', status: 'running', createdAt: 5, updatedAt: 5, translationEngine: 'local' }),
    job({ id: 'wait', kind: 'youtube_transcript', bookId: 'book-a', status: 'pending', createdAt: 2, updatedAt: 2 }),
    job({ id: 'done', kind: 'book_audiobook', bookId: 'book-a', status: 'done', createdAt: 1, updatedAt: 9, audiobookPackId: 'ab_1' }),
    job({ id: 'private', kind: 'book_translation', bookId: 'secret', status: 'running', createdAt: 1, updatedAt: 1 }),
    job({ id: 'news', kind: 'book_translation', bookId: 'news:today', status: 'pending', createdAt: 1, updatedAt: 1 }),
    job({ id: 'comic', kind: 'book_translation', bookId: 'book-c', status: 'pending', createdAt: 1, updatedAt: 1 }),
  ], visible, books);

  assert.deepEqual(listed.map((item) => item.id), ['run', 'wait', 'done']);
  assert.equal(listed[0].translationEngine, 'local');
});

test('whole-book translation is queued with the saved engine and never marked to run on the phone', () => {
  const queued = planEnqueueDesktopWork({
    kind: 'book_translation',
    book: prose,
    savedTranslationEngine: 'local',
    savedBookLanguage: 'ja',
  });
  assert.equal(queued.ok, true);
  assert.equal(queued.runsOn, 'desktop');
  assert.equal(queued.params.translationEngine, 'local');
  assert.equal(queued.params.targetLanguage, 'ja');
  assert.equal(queued.params.bookId, 'book-a');

  const explicit = planEnqueueDesktopWork({
    kind: 'book_translation',
    book: prose,
    language: 'en',
    savedTranslationEngine: 'hy_mt',
    savedBookLanguage: 'ja',
  });
  assert.equal(explicit.params.targetLanguage, 'en');
  assert.equal(explicit.params.translationEngine, 'hy_mt');

  const fallback = planEnqueueDesktopWork({
    kind: 'book_translation',
    book: prose,
    savedDefaultLanguage: 'auto',
  });
  assert.equal(fallback.params.targetLanguage, 'zh-CN');
  assert.equal(fallback.params.translationEngine, 'llm');
});

test('enqueue refuses a missing book, news, image books, and an unknown language', () => {
  assert.equal(planEnqueueDesktopWork({ kind: 'book_translation', book: null }).code, AGENT_APP_ERRORS.bookNotFound);
  assert.equal(planEnqueueDesktopWork({ kind: 'book_audiobook', book: news }).code, AGENT_APP_ERRORS.newsNotDesktop);
  assert.equal(planEnqueueDesktopWork({ kind: 'book_translation', book: comic }).code, AGENT_APP_ERRORS.imageBook);
  assert.equal(planEnqueueDesktopWork({ kind: 'book_translation', book: archiveComic }).code, AGENT_APP_ERRORS.imageBook);
  assert.equal(
    planEnqueueDesktopWork({ kind: 'book_translation', book: prose, language: 'klingon' }).code,
    AGENT_APP_ERRORS.languageInvalid,
  );
  assert.equal(
    planEnqueueDesktopWork({ kind: 'book_audiobook', book: prose, language: 'nope', savedTts: savedEdge }).code,
    AGENT_APP_ERRORS.languageInvalid,
  );
});

test('audiobook pack uses the saved voice and does not force a local engine', () => {
  const edge = planEnqueueDesktopWork({
    kind: 'book_audiobook',
    book: prose,
    language: 'zh-CN',
    savedTts: savedEdge,
  });
  assert.equal(edge.ok, true);
  assert.equal(edge.runsOn, 'desktop');
  assert.equal(edge.params.engine, 'edge');
  assert.equal(edge.params.voice, 'zh-CN-XiaoxiaoNeural');
  assert.equal(edge.params.language, 'zh-CN');

  const local = planEnqueueDesktopWork({
    kind: 'book_audiobook',
    book: prose,
    language: 'zh-CN',
    savedTts: savedLocal,
  });
  assert.equal(local.params.engine, 'local_zipvoice');

  const unsupported = planEnqueueDesktopWork({
    kind: 'book_audiobook',
    book: prose,
    language: 'ja',
    savedTts: savedLocal,
  });
  assert.equal(unsupported.params.engine, 'edge');
  assert.equal(unsupported.runsOn, 'desktop');
});

test('clearing a cloud pack deletes exactly one desktop pack and leaves translations alone', () => {
  const visible = new Set(['book-a']);
  const cloud = [{ packId: 'ab_cloud', bookId: 'book-a', bookTitle: 'Readable' }];
  const jobs = [
    { id: 'audio-job', kind: 'book_audiobook', bookId: 'book-a', bookTitle: 'Readable', status: 'done', audiobookPackId: 'ab_cloud' },
    { id: 'translation-job', kind: 'book_translation', bookId: 'book-a', bookTitle: 'Readable', status: 'done' },
  ];
  const cleared = planClearCloudAudiobookPack({
    packId: 'ab_cloud',
    canDeleteCloud: true,
    cloudPacks: cloud,
    jobs,
    visibleBookIds: visible,
  });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.deleteCloud, true);
  assert.equal(cleared.packId, 'ab_cloud');
  assert.equal(cleared.jobId, 'audio-job');

  const fromBook = planClearCloudAudiobookPack({
    bookId: 'book-a',
    canDeleteCloud: true,
    cloudPacks: [],
    jobs,
    visibleBookIds: visible,
  });
  assert.equal(fromBook.ok, true);
  assert.equal(fromBook.deleteCloud, true);
  assert.equal(fromBook.jobId, 'audio-job');
});

test('clear refuses the wrong pack, a private book, a pack still being made, and a browser', () => {
  const visible = new Set(['book-a']);
  const base = {
    canDeleteCloud: true,
    cloudPacks: [
      { packId: 'ab_one', bookId: 'book-a', bookTitle: 'Readable' },
      { packId: 'ab_two', bookId: 'book-a', bookTitle: 'Readable' },
      { packId: 'ab_secret', bookId: 'secret', bookTitle: 'Private' },
    ],
    jobs: [
      { id: 'making', kind: 'book_audiobook', bookId: 'book-a', status: 'running', audiobookPackId: 'ab_live' },
    ],
    visibleBookIds: visible,
  };

  assert.equal(planClearCloudAudiobookPack({ ...base, canDeleteCloud: false, packId: 'ab_one' }).code, AGENT_APP_ERRORS.cloudClearUnavailable);
  assert.equal(planClearCloudAudiobookPack({ ...base, packId: 'ab_missing' }).code, AGENT_APP_ERRORS.packNotFound);
  assert.equal(planClearCloudAudiobookPack({ ...base, packId: 'ab_secret' }).code, AGENT_APP_ERRORS.packNotFound);
  assert.equal(planClearCloudAudiobookPack({ ...base, bookId: 'secret' }).code, AGENT_APP_ERRORS.bookNotFound);
  assert.equal(planClearCloudAudiobookPack({ ...base, packId: 'ab_live' }).code, AGENT_APP_ERRORS.packInProgress);
  const ambiguous = planClearCloudAudiobookPack({ ...base, bookId: 'book-a' });
  assert.equal(ambiguous.code, AGENT_APP_ERRORS.packAmbiguous);
  assert.deepEqual(ambiguous.packs.map((pack) => pack.pack_id), ['ab_one', 'ab_two']);
  assert.equal(planClearCloudAudiobookPack({ ...base }).code, AGENT_APP_ERRORS.packNotFound);
});

test('Dropbox status reports the connection and drops tokens and account ids', () => {
  const connected = dropboxStatusForAgent({
    connected: true,
    account: 'reader@example.com',
    lastSync: 10,
    dropboxSupported: true,
    accountId: 'dbid:secret',
    token: 'sl.secret-token',
  });
  assert.equal(connected.ok, true);
  assert.equal(connected.connected, true);
  assert.equal(connected.account, 'reader@example.com');
  assert.equal(JSON.stringify(connected).includes('secret'), false);
  assert.equal('token' in connected, false);
  assert.equal('accountId' in connected, false);

  const offline = dropboxStatusForAgent({ connected: false, account: '   ', dropboxSupported: true });
  assert.equal(offline.connected, false);
  assert.equal(offline.account, null);

  const unavailable = dropboxStatusForAgent({ unavailable: true });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.connected, false);
  assert.equal(unavailable.code, AGENT_APP_ERRORS.dropboxStatusUnavailable);
});
