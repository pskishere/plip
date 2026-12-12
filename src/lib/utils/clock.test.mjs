import test from 'node:test';
import assert from 'node:assert/strict';
import { formatClock, formatClockShort } from './clock.ts';

test('short times drop the hour part', () => {
  assert.equal(formatClock(0), '0:00');
  assert.equal(formatClock(5), '0:05');
  assert.equal(formatClock(65), '1:05');
  assert.equal(formatClock(600), '10:00');
});

test('an hour or more keeps the hour part', () => {
  assert.equal(formatClock(3600), '1:00:00');
  assert.equal(formatClock(3725), '1:02:05');
});

test('negative and broken input are clamped to zero', () => {
  assert.equal(formatClock(-12), '0:00');
  assert.equal(formatClock(Number.NaN), '0:00');
  assert.equal(formatClock(Number.POSITIVE_INFINITY), '0:00');
});

test('fractional seconds are truncated', () => {
  assert.equal(formatClock(59.9), '0:59');
});

test('the short form always shows minutes and seconds', () => {
  assert.equal(formatClockShort(65), '1:05');
  assert.equal(formatClockShort(600), '10:00');
  assert.equal(formatClockShort(3600), '60:00');
});

test('the short form can pad the minutes like the old renderer did', () => {
  assert.equal(formatClockShort(65, true), '01:05');
  assert.equal(formatClockShort(600, true), '10:00');
});
