import assert from 'node:assert/strict';
import test from 'node:test';

const { pickPlayableVideo, resolveHttpUrl } = await import('./videoSource.ts');

test('keeps an mp4 source and skips a streaming playlist', () => {
  const picked = pickPlayableVideo(
    [
      { src: 'https://cdn.example/clip.m3u8', type: 'application/x-mpegURL' },
      { src: '/media/clip.mp4', type: 'video/mp4' },
    ],
    (src) => resolveHttpUrl(src, 'https://news.example/story'),
  );
  assert.deepEqual(picked, {
    src: 'https://news.example/media/clip.mp4',
    mime: 'video/mp4',
  });
});

test('keeps a remote file with a video extension when the type is missing', () => {
  const picked = pickPlayableVideo(
    [{ src: 'https://cdn.example/a.webm' }],
    (src) => src,
  );
  assert.equal(picked?.src, 'https://cdn.example/a.webm');
  assert.equal(picked?.mime, undefined);
});

test('drops a remote link that is not a video file', () => {
  const picked = pickPlayableVideo(
    [{ src: 'https://news.example/story' }, { src: 'javascript:alert(1)', type: 'video/mp4' }],
    (src) => resolveHttpUrl(src, 'https://news.example/story'),
  );
  assert.equal(picked, null);
});

test('keeps a packaged video path for the book to load', () => {
  const picked = pickPlayableVideo(
    [{ src: '../video/clip.mov', type: 'video/quicktime' }],
    (src) => src,
  );
  assert.equal(picked?.src, '../video/clip.mov');
  assert.equal(picked?.mime, 'video/quicktime');
});
