import type { PinyinDensity } from './studyPinyin';

export type PhonicsChunkKind =
  | 'stressed_vowel'
  | 'vowel'
  | 'r_controlled'
  | 'schwa'
  | 'consonant'
  | 'digraph_special'
  | 'silent'
  | 'affix';

export type PhonicsRuleTag =
  | 'silent_letter'
  | 'special_digraph'
  | 'common_affix'
  | 'r_controlled'
  | 'vowel_team'
  | 'magic_e'
  | 'schwa_reduction'
  | 'irregular_sight'
  | 'multisyllable';

export interface PhonicsChunk {
  /** Exact letter substring from the original word (e.g. "ph", "igh", "b", "tious"). */
  grapheme: string;
  /** IPA representation of this chunk (empty string for silent letters). */
  ipa: string;
  /** Adult-friendly intuitive respelling cue (e.g. "f", "eye", "—", "shus"). */
  respelling: string;
  /** ARPAbet phoneme codes aligned to this chunk (e.g. ["F"], ["AY1"], []). */
  arpabet: string[];
  kind: PhonicsChunkKind;
  /** Concise rule label for tooltip / highlight badge (e.g. "ph → /f/", "silent b"). */
  ruleLabel?: string;
  /** Speakable cue used when clicking this chunk in isolation. */
  speakCue?: string;
}

export interface PhonicsSyllable {
  /** Exact letter substring for this syllable (concatenation of chunk graphemes). */
  text: string;
  /** IPA for this syllable without stress prefix (e.g. "fə", "nɑːm"). */
  ipa: string;
  /** Intuitive respelling (UPPERCASE when primary stressed, e.g. "NOM"). */
  respelling: string;
  /** 0 = unstressed, 1 = primary stress, 2 = secondary stress. */
  stress: 0 | 1 | 2;
  /** Speakable phonetic syllable cue for slow syllable-by-syllable blending. */
  speakCue: string;
  chunks: PhonicsChunk[];
}

export interface PhonicsRuleInsight {
  id: string;
  tag: PhonicsRuleTag;
  /** Short pattern title, e.g. "ch → /k/" or "silent b" or "-tious → /ʃəs/". */
  pattern: string;
  /** i18n-friendly key or concise Chinese summary explaining the rule for adult learners. */
  summary: string;
  /** 3–4 familiar anchor words sharing the same phonics pattern. */
  examples: string[];
}

export interface PhonicsQuizTarget {
  /** UTF-16 offset range inside `word` for the highest-value tricky grapheme to blank out. */
  start: number;
  end: number;
  /** Exact lowercase answer substring for the blanked grapheme. */
  answer: string;
  /** IPA cue for the blanked portion (e.g. "/f/" or "静音"). */
  hintIpa: string;
  /** Short rule hint shown if the learner gets it wrong or asks for a hint. */
  hintRule: string;
}

export interface EnglishWordPhonics {
  /** Display word preserving original capitalization (trimmed of surrounding punctuation). */
  word: string;
  /** Lowercase normalized lookup key. */
  normalized: string;
  /** Dictionary hit, inflection-derived from base dict entry, or heuristic rule fallback. */
  source: 'dict' | 'inflected' | 'heuristic';
  /** Full US IPA wrapped in slashes with primary/secondary stress marks, e.g. "/fəˈnɑːmənɑːn/". */
  ipa: string;
  /** Syllable-dotted spelling with stress marker, e.g. "phe·ˈnom·e·non". */
  syllableSpelling: string;
  /** Compact inline ruby cue (syllable-dotted IPA, e.g. "fə·ˈnɑː·mə·nɑːn"). */
  inlineRuby: string;
  /** Full intuitive respelling, e.g. "fuh · NOM · uh · non". */
  respelling: string;
  syllables: PhonicsSyllable[];
  tags: PhonicsRuleTag[];
  insights: PhonicsRuleInsight[];
  /** True when the word merits phonics assistance for adult readers (non-basic / tricky / ≥3 syllables). */
  isNotable: boolean;
  /** Optional targeted tricky grapheme for vocabulary cloze spelling practice. */
  quizTarget?: PhonicsQuizTarget;
}

export interface EnglishPhonicsRun {
  /** Exact UTF-16 substring from the source paragraph text. */
  text: string;
  /** UTF-16 start offset within the paragraph text. */
  start: number;
  /** UTF-16 end offset within the paragraph text. */
  end: number;
  /** Compact ruby label shown above the word when annotated (e.g. syllable-dotted IPA). */
  ruby?: string;
  /** Lowercase normalized word key when this run is an annotated English word. */
  word?: string;
  /** Syllable-dotted spelling for tooltip/popover preview. */
  syllableSpelling?: string;
}

export type EnglishPhonicsDensity = PinyinDensity;

export interface PhonicsBreakdownCardProps {
  /** Raw selected text or single English word (component extracts/analyzes safely). */
  term: string;
  /** Optional pre-analyzed phonics result to avoid duplicate work. */
  phonics?: EnglishWordPhonics | null;
  /** "drawer" for WordLookupDrawer; "compact" for StudyPopover. */
  variant?: 'drawer' | 'compact';
  /** Private book flag: when true, audio playback stays strictly on-device (no network TTS). */
  isPrivate?: boolean;
  /** Optional callback to pause audiobook narration before playing phonics audio. */
  onPauseListening?: () => void;
  /** Optional callback to speak the full word using host audio player. */
  onSpeakWord?: (word: string, rate: 1 | 0.75) => void;
  /** Optional toast feedback callback. */
  onToast?: (message: string) => void;
}
