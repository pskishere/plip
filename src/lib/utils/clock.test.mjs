import test from 'node:test';
import assert from 'node:assert/strict';
import { formatClock, formatClockShort } from './clock.ts';

test('formatClock formats mm:ss, hh:mm:ss, truncates fractions, and clamps invalid inputs', () => {
  assert.equal(formatClock(0), '0:00');
  assert.equal(formatClock(5), '0:05');
  assert.equal(formatClock(59.9), '0:59');
  assert.equal(formatClock(65), '1:05');
  assert.equal(formatClock(3600), '1:00:00');
  assert.equal(formatClock(3725), '1:02:05');
  assert.equal(formatClock(-12), '0:00');
  assert.equal(formatClock(Number.NaN), '0:00');
  assert.equal(formatClock(Number.POSITIVE_INFINITY), '0:00');
});

test('formatClockShort keeps total minutes and supports optional minute padding', () => {
  assert.equal(formatClockShort(65), '1:05');
  assert.equal(formatClockShort(3600), '60:00');
  assert.equal(formatClockShort(65, true), '01:05');
  assert.equal(formatClockShort(600, true), '10:00');
});
