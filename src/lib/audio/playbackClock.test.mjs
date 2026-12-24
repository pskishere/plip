import assert from 'node:assert/strict';
import test from 'node:test';
import { PlaybackClock } from './playbackClock.ts';

function simulatedClock() {
  let time = 0;
  return {
    clock: new PlaybackClock(() => time),
    advance: milliseconds => { time += milliseconds; },
  };
}

test('accumulates short sentences across loading gaps and saves each whole second once', () => {
  const { clock, advance } = simulatedClock();
  for (let index = 0; index < 25; index++) {
    clock.start();
    advance(600);
    clock.pause();
    advance(1200);
    assert.equal(clock.read().readingSeconds, index === 24 ? 15 : 0);
  }
  assert.equal(clock.read(true).readingSeconds, 0);
});

test('flushing on pause retains fractional time for the same book', () => {
  const { clock, advance } = simulatedClock();
  clock.start();
  advance(1600);
  clock.pause();
  assert.equal(clock.read(true).readingSeconds, 1);
  advance(60_000);
  clock.start();
  advance(400);
  assert.equal(clock.read(true).readingSeconds, 1);
  assert.equal(clock.read(true).readingSeconds, 0);
});

test('discarding a book’s fractional remainder keeps it out of the next book’s time', () => {
  const { clock, advance } = simulatedClock();
  clock.start();
  advance(1900);
  clock.pause();
  assert.equal(clock.read(true).readingSeconds, 1);
  clock.clearReadingRemainder();
  clock.start();
  advance(400);
  assert.equal(clock.read(true).readingSeconds, 0);
});

test('sleep counts only playback, fades across sentences, and flushes the last seconds', () => {
  const { clock, advance } = simulatedClock();
  clock.setSleepSeconds(12);
  clock.start();
  advance(7000);
  clock.pause();
  advance(60_000);
  assert.equal(clock.read().sleepRemainingSeconds, 5);
  assert.equal(clock.volume, 0.5);
  clock.start();
  advance(5000);
  assert.deepEqual(clock.read(), {
    readingSeconds: 12,
    sleepRemainingSeconds: 0,
    sleepExpired: true,
  });
  clock.pause();
  clock.setSleepSeconds(null);
  assert.equal(clock.volume, 1);
  assert.equal(clock.read(true).readingSeconds, 0);
});
