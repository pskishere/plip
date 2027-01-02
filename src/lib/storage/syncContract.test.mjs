/**
 * Cross-language sync contract tests verifying that the TypeScript Web sync engine
 * (`bookSidecarSync.ts` / `bookAssetSync.ts`) and Rust native sync engine
 * (`src-tauri/src/library_sync.rs`) agree on canonical asset naming, wire JSON
 * schemas, tombstone semantics, and private-shelf isolation.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { sha256Hex } from '../bytes.ts';
import {
  bookSidecarAssetName,
  decodeBookSidecar,
  emptyBookSidecar,
  encodeBookSidecar,
  indexEntriesByBook,
  mergeBookSidecar,
} from './bookSidecarSync.ts';
import {
  mergeBookGlossaryJson,
  mergeChapterStudyJson,
  mergeChapterTranslationJson,
  originalFileAssetName,
  versionedBookShardAssetName,
  versionedOriginalFileAssetName,
  versionedStudyShardAssetName,
  versionedTranslationShardAssetName,
} from './bookAssetSync.ts';
import { assetPath } from './cloudPaths.ts';
import { mergeDesktopComputeJobStores } from '../media/desktopComputeJobsCore.ts';
import {
  canonicalizeWebdavEtag,
  etagsMatch,
  formatIfMatchEtag,
} from '../cloudSync.ts';

const fixtures = JSON.parse(
  readFileSync(new URL('./sync-contract-fixtures.json', import.meta.url), 'utf8'),
);

test('TS sync engine emits canonical asset name prefixes and SHA-256 slices', async () => {
  const bookId = 'contract-book-01';
  const hash32 = (await sha256Hex(bookId)).slice(0, 32);

  // Sidecar v2 name
  assert.equal(await bookSidecarAssetName(bookId), `plip-book-v2-${hash32}.json`);

  // Original PDF & non-PDF file asset names (legacy + content-addressed versioned)
  assert.equal(await originalFileAssetName(bookId, 'pdf'), `plip-pdf-v1-${hash32}.pdf`);
  assert.equal(await originalFileAssetName(bookId, 'epub'), `plip-file-v2-${hash32}.epub`);

  const contentHash = await sha256Hex('contract-content-01');
  assert.equal(
    await versionedBookShardAssetName(bookId, contentHash),
    `plip-book-v1-${hash32}-${contentHash.slice(0, 16)}.json.gz`,
  );
  assert.equal(
    await versionedTranslationShardAssetName(bookId, contentHash),
    `plip-trans-v1-${hash32}-${contentHash.slice(0, 16)}.json.gz`,
  );
  assert.equal(
    await versionedStudyShardAssetName(bookId, contentHash),
    `plip-study-v1-${hash32}-${contentHash.slice(0, 16)}.json.gz`,
  );
  assert.equal(
    await versionedOriginalFileAssetName(bookId, 'pdf', contentHash),
    `plip-pdf-v1-${hash32}-${contentHash.slice(0, 16)}.pdf`,
  );
  assert.equal(
    await versionedOriginalFileAssetName(bookId, 'EPUB', contentHash),
    `plip-file-v2-${hash32}-${contentHash.slice(0, 16)}.epub`,
  );
});

test('WebDAV ETag normalization canonicalizes strong ETags and rejects unsafe If-Match values', () => {
  // Quoted and bare strong ETags canonicalize identically and emit RFC 9110 quoted If-Match.
  assert.equal(canonicalizeWebdavEtag('"abc123"'), '"abc123"');
  assert.equal(canonicalizeWebdavEtag('abc123'), '"abc123"');
  assert.equal(canonicalizeWebdavEtag('  abc123  '), '"abc123"');
  assert.equal(formatIfMatchEtag('"abc123"'), '"abc123"');
  assert.equal(formatIfMatchEtag('abc123'), '"abc123"');
  assert.equal(etagsMatch('"abc123"', 'abc123'), true);
  assert.equal(etagsMatch('"abc123"', '"xyz789"'), false);

  // Weak, wildcard, empty, and synthetic ETags are rejected for If-Match conditional writes.
  for (const unsafe of ['', '   ', '*', 'W/"abc"', 'w/"abc"', 'm:1700000:10', 'sha256:abcd']) {
    assert.equal(formatIfMatchEtag(unsafe), null, `expected null If-Match for ${JSON.stringify(unsafe)}`);
  }
});

test('Rust-shaped BookSidecar wire payload decodes losslessly in TS and honors private-shelf republish', async () => {
  const bookId = 'shared-wire-book';
  // Exact wire JSON shape emitted by Rust `BookSidecar` struct (`#[serde(tag = "kind", rename_all = "snake_case")]`)
  const rustWire = {
    version: 1,
    book_id: bookId,
    entries: {
      [`b:${bookId}`]: {
        book: bookId,
        revision: 1700000000000,
        data: null, // tombstoned when previously moved to private shelf
      },
    },
    translations: {},
    plugins: { 'plip.custom': { ok: true } },
  };
  const decoded = decodeBookSidecar(new TextEncoder().encode(JSON.stringify(rustWire)));
  assert.equal(decoded.book_id, bookId);
  assert.equal(decoded.entries[`b:${bookId}`].data, null);
  assert.deepEqual(decoded.plugins, { 'plip.custom': { ok: true } });

  // When a book leaves the private shelf (present in baseline.privateBooks, now public locally),
  // TS mergeBookSidecar must republish it over the tombstone (matching Rust `baseline_for_book`).
  const localMeta = {
    id: bookId,
    title: 'Republished Book',
    author: 'Author',
    format: 'epub',
    fileName: 'book.epub',
    fileSize: 100,
    coverTheme: 'classic',
    totalChapters: 1,
    totalChars: 5,
    toc: [],
    group: '',
    addedAt: 10,
    lastReadAt: 10,
    progress: { chapterIndex: 0, blockIndex: 0, scrollRatio: 0, percent: 0 },
    readingSeconds: 0,
    finished: false,
  };
  const localEntries = new Map([
    [
      `b:${bookId}`,
      {
        kind: 'book',
        meta: localMeta,
        chapters: [{ id: `${bookId}:0`, bookId, index: 0, title: 'Ch 1', blocks: [{ type: 'paragraph', text: 'hello' }] }],
      },
    ],
  ]);
  const byBook = indexEntriesByBook(localEntries);
  const plan = await mergeBookSidecar({
    bookId,
    localEntries,
    scopedLocalEntries: byBook.get(bookId),
    localPrivate: false,
    localBaseline: { records: {}, privateBooks: [bookId] },
    remote: decoded,
    now: 1700000001000,
  });
  assert.equal(plan.mergedState.entries[`b:${bookId}`]?.data?.kind, 'book');
  const encoded = JSON.parse(new TextDecoder().decode(encodeBookSidecar({
    ...emptyBookSidecar(bookId),
    entries: plan.mergedState.entries,
  })));
  assert.equal(encoded.version, 1);
  assert.equal(encoded.book_id, bookId);
});

test('shared contract fixture: assetPaths resolve identically', () => {
  for (const { asset, expectedPath } of fixtures.assetPaths) {
    assert.equal(assetPath(asset), expectedPath, `assetPath(${asset})`);
  }
});

test('shared contract fixture: chapterTranslationMerge matches for preferLocal true and false', () => {
  const { key, remote, local, expectedPreferLocal, expectedPreferRemote, expectedUpdatedAt } =
    fixtures.chapterTranslationMerge;
  const mergedLocal = JSON.parse(
    mergeChapterTranslationJson(key, JSON.stringify(remote), JSON.stringify(local), true),
  );
  assert.deepEqual(mergedLocal.paragraphs, expectedPreferLocal);
  assert.equal(mergedLocal.updatedAt, expectedUpdatedAt);
  assert.equal(mergedLocal.engine, local.engine);

  const mergedRemote = JSON.parse(
    mergeChapterTranslationJson(key, JSON.stringify(remote), JSON.stringify(local), false),
  );
  assert.deepEqual(mergedRemote.paragraphs, expectedPreferRemote);
  assert.equal(mergedRemote.updatedAt, expectedUpdatedAt);
  assert.equal(mergedRemote.engine, remote.engine);
});

test('shared contract fixture: chapterStudyMerge combines paragraphs non-destructively', () => {
  const { key, remote, local, expectedParagraphKeys, expectedUpdatedAt } = fixtures.chapterStudyMerge;
  const merged = JSON.parse(
    mergeChapterStudyJson(key, JSON.stringify(remote), JSON.stringify(local), true),
  );
  assert.deepEqual(Object.keys(merged.paragraphs).sort(), [...expectedParagraphKeys].sort());
  assert.equal(merged.updatedAt, expectedUpdatedAt);
  assert.equal(merged.paragraphs['0'].textHash, 'h0');
  assert.equal(merged.paragraphs['1'].textHash, 'h1');
  // Preferences keys must defer to LWW (return null).
  assert.equal(
    mergeChapterStudyJson('book_study_v1:6:book_1:preferences', JSON.stringify(remote), JSON.stringify(local), true),
    null,
  );
});

test('shared contract fixture: glossaryMerge unions terms case-insensitively and preserves explicit clear', () => {
  const { remote, local, expectedPreferLocalEntries, expectedUpdatedAt } = fixtures.glossaryMerge;
  const merged = JSON.parse(
    mergeBookGlossaryJson(JSON.stringify(remote), JSON.stringify(local), true),
  );
  assert.deepEqual(merged.entries, expectedPreferLocalEntries);
  assert.equal(merged.updatedAt, expectedUpdatedAt);

  // Explicit empty glossary on either side returns null so LWW decides.
  assert.equal(
    mergeBookGlossaryJson(
      JSON.stringify(remote),
      JSON.stringify({ updatedAt: 3000, entries: [] }),
      true,
    ),
    null,
  );
});

test('shared contract fixture: jobsMerge honors tie-breaking, lease expiry, removals, and maxStoredJobs cap', () => {
  const { now, remote, local, expected } = fixtures.jobsMerge;
  const merged = mergeDesktopComputeJobStores(remote, local, now);
  const book1 = merged.jobs.find((job) => job.id === 'book_translation:book_1:zh-CN');
  const book2 = merged.jobs.find((job) => job.id === 'book_translation:book_2:en');
  const removed = merged.jobs.find((job) => job.id === expected.removedAbsentId);
  assert.equal(book1?.status, expected.book1Status);
  assert.equal(book2?.claimedBy, expected.book2ClaimedBy);
  assert.equal(book2?.leaseExpiresAt, expected.book2LeaseExpiresAt);
  assert.equal(removed, undefined);

  // 65-job overflow must trim to maxStoredJobs (60) keeping newest jobs.
  const overflowJobs = Array.from({ length: 65 }, (_, i) => ({
    id: `book_translation:book_${i}:zh-CN`,
    kind: 'book_translation',
    bookId: `book_${i}`,
    bookTitle: `Book ${i}`,
    targetLanguage: 'zh-CN',
    status: 'pending',
    createdAt: now - 10_000 + i,
    updatedAt: now - 10_000 + i,
  }));
  const trimmed = mergeDesktopComputeJobStores(
    { updatedAt: now, jobs: overflowJobs.slice(0, 35) },
    { updatedAt: now, jobs: overflowJobs.slice(35) },
    now,
  );
  assert.equal(trimmed.jobs.length, fixtures.maxStoredJobs);
});
