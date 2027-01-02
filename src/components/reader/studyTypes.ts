import type {
  StudyGrammarItem,
  StudyKeywordItem,
  StudyTrack,
  StudyWordItem,
} from '../../lib/ai/studyAnnotations';
import type {
  SentencePlaybackItem,
  SentenceSpeechRate,
} from '../../lib/audio/sentenceAudioPlayer';

export interface StudyAudioPlayParams {
  key: string;
  text: string;
  language?: string;
  rate?: SentenceSpeechRate;
  queue?: readonly SentencePlaybackItem[];
}

export interface StudyTokenClickPayload {
  track: StudyTrack;
  blockIndex: number;
  language?: string;
  term: string;
  word?: StudyWordItem;
  keyword?: StudyKeywordItem;
  sentenceText: string;
  sentenceIndex: number;
  grammar?: StudyGrammarItem[];
  rect: DOMRect;
}

export interface StudyPopoverState {
  track: StudyTrack;
  blockIndex: number;
  language?: string;
  term?: string;
  word?: StudyWordItem;
  keyword?: StudyKeywordItem;
  sentenceText: string;
  sentenceIndex: number;
  grammar?: StudyGrammarItem[];
  rect: DOMRect;
}

export interface StudyFloatingCardState {
  key: string;
  track: StudyTrack;
  blockIndex: number;
  rect?: DOMRect;
}

export interface HoveredStudySentence {
  key: string;
  track: StudyTrack;
  blockIndex: number;
  sentenceIndex: number;
  text: string;
  language?: string;
  hasGrammar: boolean;
  hasStudyInfo: boolean;
  rect: DOMRect;
}

export function studyCardKey(track: StudyTrack, blockIndex: number): string {
  return `${track}:${blockIndex}`;
}

export function studyParagraphPlaybackKey(track: StudyTrack, blockIndex: number): string {
  return `para:${track}:${blockIndex}`;
}

export function studySentencePlaybackKey(track: StudyTrack, blockIndex: number, sentenceIndex: number): string {
  return `sent:${track}:${blockIndex}:${sentenceIndex}`;
}

export function studyWordPlaybackKey(track: StudyTrack, blockIndex: number, term: string): string {
  return `word:${track}:${blockIndex}:${term.toLowerCase()}`;
}
