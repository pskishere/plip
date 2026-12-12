import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cueSections, parseSubtitleFile, subtitleFormatOf, subtitleMatchesMedia,
} from './subtitleParser.ts';

const srt = `1
00:00:01,000 --> 00:00:03,500
<b>Hello</b> world

2
00:00:04,000 --> 00:00:06,000
Second line
with two rows

3
00:00:10,200 --> 00:00:12,000
- Speaker: Third cue
`;

const vtt = `WEBVTT

00:00:01.000 --> 00:00:03.500
Hello world

00:00:04.000 --> 00:00:06.000
Second line
`;

const ass = `[Script Info]
Title: test

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,Hello, with comma\\Nsecond row
Dialogue: 0,0:00:04.00,0:00:06.00,Default,,0,0,0,,{\\an8}Styled text
`;

test('parses srt cues with markup cleanup and multi-row joins', () => {
  const cues = parseSubtitleFile('movie.srt', srt);
  assert.equal(cues.length, 3);
  assert.deepEqual(
    [cues[0].start, cues[0].end],
    [1, 3.5],
  );
  assert.equal(cues[0].text, 'Hello world');
  assert.equal(cues[1].text, 'Second line\nwith two rows');
  assert.equal(cues[2].text, 'Speaker: Third cue');
  assert.deepEqual(
    [cues[2].start, cues[2].end],
    [10.2, 12],
  );
});

test('parses webvtt by reusing srt block logic', () => {
  const cues = parseSubtitleFile('movie.vtt', vtt);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, 'Hello world');
  assert.equal(cues[1].text, 'Second line');
});

test('parses ass dialogue rows including commas and style blocks', () => {
  const cues = parseSubtitleFile('movie.ass', ass);
  assert.equal(cues.length, 2);
  assert.equal(cues[0].text, 'Hello, with comma\nsecond row');
  assert.equal(cues[1].text, 'Styled text');
});

test('cue sections split long timelines into ~10 minute chapters', () => {
  const cues = [];
  for (let i = 0; i < 120; i++) {
    cues.push({ start: i * 10, end: i * 10 + 9, text: `cue ${i}` });
  }
  const sections = cueSections(cues, 600);
  assert.ok(sections.length >= 2);
  assert.ok(sections[0].cues.length < cues.length);
  assert.equal(sections[0].cues.at(-1).end <= sections[1].cues[0].start, true);
});

test('subtitle format detection and media pairing', () => {
  assert.equal(subtitleFormatOf('a.SRT'), 'srt');
  assert.equal(subtitleFormatOf('a.vtt'), 'vtt');
  assert.equal(subtitleFormatOf('a.ass'), 'ass');
  assert.equal(subtitleFormatOf('a.ssa'), 'ass');
  assert.equal(subtitleFormatOf('a.mp4'), undefined);
  assert.equal(subtitleMatchesMedia('Movie 2024.mp4', 'movie 2024.srt'), true);
  assert.equal(subtitleMatchesMedia('Movie.mp4', 'other.vtt'), false);
  assert.equal(subtitleMatchesMedia('Movie.mp4', 'movie.mp4'), false);
});
