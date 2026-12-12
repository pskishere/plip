import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyYoutubeSource } from './youtubeSource.ts';

const VIDEO_ID = 'dQw4w9WgXcQ';

test('a playlist URL is a collection, not a video', () => {
  const source = classifyYoutubeSource('https://www.youtube.com/playlist?list=PLabcdef123');
  assert.equal(source.kind, 'playlist');
  assert.equal(source.id, 'PLabcdef123');
});

test('a channel handle is a collection', () => {
  const source = classifyYoutubeSource('https://www.youtube.com/@OpenAI');
  assert.equal(source.kind, 'channel');
  assert.equal(source.id, 'OpenAI');
});

test('a channel id is a collection', () => {
  const source = classifyYoutubeSource('https://www.youtube.com/channel/UCabcdefgh');
  assert.equal(source.kind, 'channel');
  assert.equal(source.id, 'UCabcdefgh');
});

test('a watch URL stays a video even with a playlist attached', () => {
  const source = classifyYoutubeSource(`https://www.youtube.com/watch?v=${VIDEO_ID}&list=PLxyz`);
  assert.equal(source.kind, 'video');
  assert.equal(source.id, VIDEO_ID);
});

test('a bare video id is a video', () => {
  const source = classifyYoutubeSource(VIDEO_ID);
  assert.equal(source.kind, 'video');
});

test('non-YouTube links are rejected', () => {
  assert.equal(classifyYoutubeSource('https://example.com/playlist?list=PL1'), undefined);
});

test('the mix playlist is not treated as a real collection', () => {
  const source = classifyYoutubeSource(`https://www.youtube.com/watch?v=${VIDEO_ID}&list=RD`);
  assert.equal(source.kind, 'video');
});
