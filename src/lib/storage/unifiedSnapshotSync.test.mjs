import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import zlib from 'node:zlib';
import {
  decodeUnifiedSnapshot,
  encodeUnifiedSnapshot,
  mergeUnifiedSnapshot,
  UNIFIED_SNAPSHOT_STATS_KEY,
  unifiedSnapshotFileName,
} from './unifiedSnapshotSync.ts';

test('unifiedSnapshotFileName matches Rust cloud_library.rs SHA-256("daily_stats:local")', async () => {
  const expectedHash = crypto.createHash('sha256').update(UNIFIED_SNAPSHOT_STATS_KEY).digest('hex');
  const actual = await unifiedSnapshotFileName();
  assert.equal(actual, `plip-library-v1-${expectedHash}.json.gz`);
});

test('Web and Native exchange books, translations, compute jobs, bus secrets, and protected AI keys over one gzip snapshot', async () => {
  const now = 1_750_000_000_000;
  // Simulate a snapshot written by Rust `library_sync.rs` (gzipped via flate2/zlib).
  const nativeBookMeta = {
    id: 'book-mac-1',
    title: 'Pride and Prejudice',
    author: 'Jane Austen',
    format: 'epub',
    fileName: 'pnp.epub',
    fileSize: 1024,
    coverTheme: 'classic',
    totalChapters: 1,
    totalChars: 200,
    toc: [],
    group: '',
    addedAt: now - 5000,
    lastReadAt: now - 1000,
    progress: { chapterIndex: 0, blockIndex: 0, scrollRatio: 0, percent: 0 },
    readingSeconds: 120,
    finished: false,
  };
  const nativeChapter = {
    id: 'book-mac-1-0',
    bookId: 'book-mac-1',
    index: 0,
    title: 'Chapter 1',
    blocks: [{ type: 'paragraph', text: 'It is a truth universally acknowledged.' }],
  };
  const nativeSnapshot = {
    version: 1,
    entries: {
      'b:book-mac-1': {
        book: 'book-mac-1',
        revision: now - 1000,
        data: {
          kind: 'book',
          updated: now - 1000,
          meta: JSON.stringify(nativeBookMeta),
          chapters: [{ id: nativeChapter.id, index: 0, json: JSON.stringify(nativeChapter) }],
        },
      },
    },
    reading: {
      '2026-12-14': { 'mac-device': 600 },
    },
    translations: {
      'book_translation_v1:10:book-mac-1:zh-CN:0': {
        book: 'book-mac-1',
        revision: now - 500,
        value: JSON.stringify({ signature: '10:123', engine: 'hy_mt', paragraphs: { 0: '凡是有钱的单身汉…' } }),
      },
    },
    ai_chats: {},
    settings: {
      device_bus_secret_v1: {
        revision: 100,
        value: JSON.stringify({ secret: '11111111111111111111111111111111', createdAt: 100 }),
      },
      desktop_compute_jobs_v1: {
        revision: now - 200,
        value: JSON.stringify({
          updatedAt: now - 200,
          jobs: [
            {
              id: 'youtube_transcript:vid-1',
              kind: 'youtube_transcript',
              bookId: 'vid-1',
              bookTitle: 'Talk',
              videoId: 'aaaaaaaaaaa',
              status: 'done',
              cueCount: 99,
              createdAt: now - 900,
              updatedAt: now - 200,
            },
          ],
        }),
      },
      ai_settings: {
        revision: now - 100,
        value: JSON.stringify({ model: 'gpt-5', provider: 'openai' }),
      },
    },
  };

  // Native gzip bytes -> Web decode.
  const nativeGz = new Uint8Array(zlib.gzipSync(Buffer.from(JSON.stringify(nativeSnapshot), 'utf8')));
  const decoded = decodeUnifiedSnapshot(nativeGz);

  // Web local state: has its own newer bus secret, its own local API key, and enqueues a desktop translation job.
  const webEntries = new Map();
  webEntries.set('s:device_bus_secret_v1', {
    kind: 'setting',
    key: 'device_bus_secret_v1',
    value: { secret: '22222222222222222222222222222222', createdAt: 200 },
  });
  webEntries.set('s:ai_settings', {
    kind: 'setting',
    key: 'ai_settings',
    value: { model: 'gpt-4o', provider: 'openai', apiKey: 'sk-web-local-only' },
  });
  webEntries.set('s:desktop_compute_jobs_v1', {
    kind: 'setting',
    key: 'desktop_compute_jobs_v1',
    value: {
      updatedAt: now,
      jobs: [
        {
          id: 'book_translation:book-mac-1:zh-CN',
          kind: 'book_translation',
          bookId: 'book-mac-1',
          bookTitle: 'Pride and Prejudice',
          targetLanguage: 'zh-CN',
          status: 'pending',
          createdAt: now,
          updatedAt: now,
        },
      ],
    },
  });

  const merged = await mergeUnifiedSnapshot({
    localEntries: webEntries,
    localPrivateBooks: new Set(),
    localBaseline: { records: {}, privateBooks: [] },
    remoteSnapshot: decoded,
    syncApiKeys: false,
    now,
  });

  // Web receives native book + translation + older bus secret, while preserving local apiKey!
  assert.equal(merged.apply.get('b:book-mac-1')?.kind, 'book');
  assert.equal(merged.apply.get('t:book_translation_v1:10:book-mac-1:zh-CN:0')?.kind, 'translation');
  assert.deepEqual(merged.apply.get('s:device_bus_secret_v1')?.value, {
    secret: '11111111111111111111111111111111',
    createdAt: 100,
  });
  assert.equal(merged.apply.get('s:ai_settings')?.value?.apiKey, 'sk-web-local-only');

  // Re-encode to gzip and verify Rust/Node zlib can gunzip it cleanly and see BOTH jobs + preserved reading stats + stripped apiKey.
  const outGz = encodeUnifiedSnapshot(merged.mergedSnapshot);
  const back = JSON.parse(zlib.gunzipSync(Buffer.from(outGz)).toString('utf8'));
  assert.deepEqual(back.reading, { '2026-12-14': { 'mac-device': 600 } });
  const mergedJobs = JSON.parse(back.settings.desktop_compute_jobs_v1.value).jobs;
  assert.equal(mergedJobs.length, 2);
  assert.ok(mergedJobs.some((j) => j.id === 'youtube_transcript:vid-1' && j.status === 'done'));
  assert.ok(mergedJobs.some((j) => j.id === 'book_translation:book-mac-1:zh-CN' && j.status === 'pending'));
  const cloudAi = JSON.parse(back.settings.ai_settings.value);
  assert.equal(cloudAi.apiKey, undefined);
});
